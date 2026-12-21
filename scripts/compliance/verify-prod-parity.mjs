#!/usr/bin/env node
/**
 * VERIFICADOR DETERMINISTA DE PARIDAD PRODUCCIÓN ↔ LOCAL (MINREPORT Ola P2)
 *
 * Modos:
 *   --offline (default para CI): valida manifiestos IaC, Dockerfile, índices Firestore,
 *             env.ts, resilient-ai-client.ts, PdfIngestionJobService.ts y web/vite.config.ts.
 *   --live:    valida vía `gcloud` en solo lectura contra `minreport-8f2a8`
 *              (Cloud Run minreport-api, 3 colas en southamerica-east1, lifecycle GCS,
 *              IAM gcp-sa-aiplatform, /health y /readyz).
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PROJECT_ID = process.env.GCP_PROJECT_ID || 'minreport-8f2a8';
const RUN_REGION = process.env.GCP_LOCATION || 'southamerica-west1';
const TASKS_REGION = process.env.CLOUD_TASKS_LOCATION || 'southamerica-east1';
const STORAGE_BUCKET = process.env.STORAGE_BUCKET || 'minreport-8f2a8.firebasestorage.app';
const SERVICE_NAME = process.env.CLOUD_RUN_SERVICE || 'minreport-api';
const REQUIRED_QUEUES = ['pdf-ingestion-queue', 'opermaq-hunt-queue', 'supply-whatsapp-queue'];

const args = new Set(process.argv.slice(2));
const isLive = args.has('--live');
const isOffline = !isLive || args.has('--offline');

const repoRoot = process.cwd();
const violations = [];
const passed = [];

function ok(label) {
    passed.push(label);
}

function fail(scope, message) {
    violations.push(`[${scope}] ${message}`);
}

function readRepoFile(relPath) {
    const abs = path.join(repoRoot, relPath);
    if (!fs.existsSync(abs)) {
        fail('ARCHIVO AUSENTE', `No existe ${relPath}`);
        return null;
    }
    return fs.readFileSync(abs, 'utf8');
}

function stripComments(source) {
    return source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
}

function checkDockerfile() {
    const content = readRepoFile('Dockerfile');
    if (!content) return;

    const checks = [
        [/ENV\s+NODE_OPTIONS\s*=.*--max-old-space-size=\d+/, 'Falta ENV NODE_OPTIONS con --max-old-space-size'],
        [/HEALTHCHECK\b[\s\S]*\/health/, 'Falta HEALTHCHECK apuntando a /health'],
        [/ENV\s+VERTEX_AI_LOCATION\s*=?\s*global\b/, 'Falta ENV VERTEX_AI_LOCATION=global'],
        [/ENV\s+CLOUD_TASKS_LOCATION\s*=?\s*southamerica-east1\b/, 'Falta ENV CLOUD_TASKS_LOCATION=southamerica-east1'],
        [/ENV\s+PDF_INGESTION_QUEUE\s*=?\s*pdf-ingestion-queue\b/, 'Falta ENV PDF_INGESTION_QUEUE=pdf-ingestion-queue'],
    ];

    let allOk = true;
    for (const [regex, err] of checks) {
        if (!regex.test(content)) {
            fail('Dockerfile', err);
            allOk = false;
        }
    }
    if (/ENV\s+CLOUD_TASKS_LOCATION\s*=?\s*southamerica-west1\b/.test(content)) {
        fail('Dockerfile', 'CLOUD_TASKS_LOCATION no puede ser southamerica-west1');
        allOk = false;
    }
    if (allOk) ok('Dockerfile (NODE_OPTIONS, HEALTHCHECK, Vertex/Tasks env)');
}

function checkCloudRunYaml() {
    const rel = 'infra/prod/cloudrun-api.yaml';
    const content = readRepoFile(rel);
    if (!content) return;

    const checks = [
        [/kind:\s*Service\b/, 'Falta kind: Service'],
        [/name:\s*minreport-api\b/, 'Falta metadata.name: minreport-api'],
        [/cloud\.googleapis\.com\/location:\s*southamerica-west1\b/, 'Falta región southamerica-west1'],
        [/timeoutSeconds:\s*900\b/, 'Falta timeoutSeconds: 900'],
        [/memory:\s*["']?4Gi["']?/, 'Falta límite memory: 4Gi'],
        [/cpu:\s*["']?2["']?/, 'Falta límite cpu: "2"'],
        [/containerConcurrency:\s*([1-9]\d?)\b/, 'Falta containerConcurrency válido'],
        [/name:\s*NODE_OPTIONS\s*\n\s*value:\s*["']?--max-old-space-size=1536["']?/, 'Falta NODE_OPTIONS=--max-old-space-size=1536'],
        [/name:\s*USE_VERTEX_AI\s*\n\s*value:\s*["']?true["']?/, 'Falta USE_VERTEX_AI=true'],
        [/name:\s*GCP_LOCATION\s*\n\s*value:\s*["']?southamerica-west1["']?/, 'Falta GCP_LOCATION=southamerica-west1'],
        [/name:\s*VERTEX_AI_LOCATION\s*\n\s*value:\s*["']?global["']?/, 'Falta VERTEX_AI_LOCATION=global'],
        [/name:\s*CLOUD_TASKS_LOCATION\s*\n\s*value:\s*["']?southamerica-east1["']?/, 'Falta CLOUD_TASKS_LOCATION=southamerica-east1'],
        [/name:\s*PDF_INGESTION_QUEUE\s*\n\s*value:\s*["']?pdf-ingestion-queue["']?/, 'Falta PDF_INGESTION_QUEUE=pdf-ingestion-queue'],
        [/name:\s*TRUST_PROXY_HOPS\s*\n\s*value:\s*["']?2["']?/, 'Falta TRUST_PROXY_HOPS=2'],
        [/startupProbe:[\s\S]*?path:\s*\/readyz/, 'Falta startupProbe con path /readyz'],
        [/readinessProbe:[\s\S]*?path:\s*\/readyz/, 'Falta readinessProbe con path /readyz'],
        [/livenessProbe:[\s\S]*?path:\s*\/health/, 'Falta livenessProbe con path /health'],
        [/secretKeyRef:/, 'Faltan referencias secretKeyRef de Secret Manager'],
    ];

    let allOk = true;
    for (const [regex, err] of checks) {
        if (!regex.test(content)) {
            fail(rel, err);
            allOk = false;
        }
    }

    if (/AIza[0-9A-Za-z_-]{20,}|BEGIN (?:RSA )?PRIVATE KEY|"type"\s*:\s*"service_account"/.test(content)) {
        fail(rel, 'Posible secreto o key JSON hardcodeada detectada en manifiesto Cloud Run');
        allOk = false;
    }

    if (allOk) ok(`${rel} (900s, 4Gi/2vCPU, probes, Secret Manager)`);
}

function checkGcsLifecycleJson() {
    const rel = 'infra/prod/gcs-tmp-lifecycle.json';
    const raw = readRepoFile(rel);
    if (!raw) return;

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        fail(rel, `JSON inválido: ${err.message}`);
        return;
    }

    const rules = parsed?.lifecycle?.rule;
    const valid =
        Array.isArray(rules) &&
        rules.some(
            (r) =>
                r?.action?.type === 'Delete' &&
                r?.condition?.age === 1 &&
                Array.isArray(r?.condition?.matchesPrefix) &&
                r.condition.matchesPrefix.includes('tmp/pdf-windows/')
        );

    if (!valid) {
        fail(rel, 'Falta regla Delete con age: 1 y matchesPrefix: ["tmp/pdf-windows/"]');
        return;
    }
    ok(`${rel} (Delete age=1 tmp/pdf-windows/)`);
}

function checkFirestoreIndexes() {
    const rel = 'firestore.indexes.json';
    const raw = readRepoFile(rel);
    if (!raw) return;

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        fail(rel, `JSON inválido: ${err.message}`);
        return;
    }

    const indexes = Array.isArray(parsed.indexes) ? parsed.indexes : [];
    const overrides = Array.isArray(parsed.fieldOverrides) ? parsed.fieldOverrides : [];

    const hasIndex = (group, fieldNames) =>
        indexes.some((idx) => {
            if (idx.collectionGroup !== group) return false;
            const fields = (idx.fields || []).map((f) => f.fieldPath);
            return fieldNames.every((name) => fields.includes(name));
        });

    const hasTtl = (group, fieldPath) =>
        overrides.some(
            (ov) => ov.collectionGroup === group && ov.fieldPath === fieldPath && ov.ttl === true
        );

    let allOk = true;
    if (!hasIndex('audit_ledger', ['shardId', 'timestamp'])) {
        fail(rel, 'Falta índice compuesto audit_ledger (shardId, timestamp)');
        allOk = false;
    }
    if (!hasIndex('audit_ledger', ['tenantId', 'timestamp'])) {
        fail(rel, 'Falta índice compuesto audit_ledger (tenantId, timestamp)');
        allOk = false;
    }
    if (!hasIndex('pdf_ingestion_jobs', ['status', 'updatedAtMs'])) {
        fail(rel, 'Falta índice compuesto pdf_ingestion_jobs (status, updatedAtMs)');
        allOk = false;
    }
    if (!hasIndex('media_registry', ['tenantId', 'scope', 'projectId', 'variant'])) {
        fail(rel, 'Falta índice compuesto media_registry (tenantId, scope, projectId, variant)');
        allOk = false;
    }
    if (!hasIndex('media_registry', ['scope', 'tenantId', 'rawInputSha256'])) {
        fail(rel, 'Falta índice compuesto media_registry (scope, tenantId, rawInputSha256)');
        allOk = false;
    }

    const requiredTtls = [
        ['pdf_ingestion_jobs', 'expiresAt'],
        ['supply_whatsapp_sessions', 'ttlExpiresAt'],
        ['supply_whatsapp_wamids', 'ttlExpiresAt'],
        ['market_demand_signals', 'ttlExpiresAt'],
        ['supply_conversation_turns', 'ttlExpiresAt'],
    ];
    for (const [group, field] of requiredTtls) {
        if (!hasTtl(group, field)) {
            fail(rel, `Falta fieldOverride TTL true para ${group}.${field}`);
            allOk = false;
        }
    }

    const hasMembersPhoneGroup = overrides.some(
        (ov) =>
            ov.collectionGroup === 'members' &&
            ov.fieldPath === 'phoneE164' &&
            Array.isArray(ov.indexes) &&
            ov.indexes.some((i) => i.queryScope === 'COLLECTION_GROUP' && i.order === 'ASCENDING')
    );
    if (!hasMembersPhoneGroup) {
        fail(rel, 'Falta fieldOverride COLLECTION_GROUP ASCENDING para members.phoneE164');
        allOk = false;
    }

    if (allOk) ok(`${rel} (audit_ledger, pdf_ingestion_jobs, media_registry, TTLs, members.phoneE164)`);
}

function checkEnvTs() {
    const rel = 'src/config/env.ts';
    const content = readRepoFile(rel);
    if (!content) return;

    const code = stripComments(content);
    let allOk = true;
    for (const token of [
        'VERTEX_AI_LOCATION',
        'CLOUD_TASKS_LOCATION',
        'PDF_INGESTION_QUEUE',
        'TRUST_PROXY_HOPS',
        'assertProductionRuntimeEnv',
        'southamerica-east1',
    ]) {
        if (!code.includes(token)) {
            fail(rel, `Falta símbolo o configuración esperada: ${token}`);
            allOk = false;
        }
    }
    if (!/cloudTasksLocation\.toLowerCase\(\)\s*===\s*'southamerica-west1'/.test(code)) {
        fail(rel, 'assertProductionRuntimeEnv debe rechazar CLOUD_TASKS_LOCATION=southamerica-west1');
        allOk = false;
    }
    if (allOk) ok(`${rel} (fail-fast prod + separación Vertex/Tasks)`);
}

function checkResilientAiClient() {
    const rel = 'src/core/resilient-ai-client.ts';
    const content = readRepoFile(rel);
    if (!content) return;

    const code = stripComments(content);
    let allOk = true;

    if (!code.includes('resolveEffectiveVertexAiLocation')) {
        fail(rel, 'Falta resolveEffectiveVertexAiLocation()');
        allOk = false;
    }
    if (/new\s+GoogleGenAI\s*\(\s*\{[\s\S]{0,240}location\s*:\s*['"]southamerica-west1['"]/.test(code)) {
        fail(rel, "Hardcode prohibido location: 'southamerica-west1' al inicializar Vertex AI");
        allOk = false;
    }
    if (/\bSWARM_MODELS\s*\[[^\]]+\]\s*=(?!=)/.test(code)) {
        fail(rel, 'Mutación global prohibida de SWARM_MODELS[...]');
        allOk = false;
    }
    if (!/Object\.freeze\s*\(/.test(code)) {
        fail(rel, 'SWARM_MODELS debe permanecer inmutable (Object.freeze)');
        allOk = false;
    }
    if (allOk) ok(`${rel} (Vertex location dinámica, SWARM_MODELS inmutable)`);
}

function checkPdfIngestionJobService() {
    const rel = 'src/core/mining/pdf-ingestion/PdfIngestionJobService.ts';
    const content = readRepoFile(rel);
    if (!content) return;

    const code = stripComments(content);
    let allOk = true;

    if (!code.includes('buildZeroPiiCloudTasksPayload')) {
        fail(rel, 'Falta buildZeroPiiCloudTasksPayload (payload Zero-PII obligatorio)');
        allOk = false;
    }
    if (!code.includes('CLOUD_TASKS_LOCATION')) {
        fail(rel, 'Falta referencia a CLOUD_TASKS_LOCATION');
        allOk = false;
    }
    if (!code.includes('PDF_INGESTION_QUEUE')) {
        fail(rel, 'Falta referencia a PDF_INGESTION_QUEUE');
        allOk = false;
    }

    const zeroPiiMatch = code.match(/export function buildZeroPiiCloudTasksPayload[\s\S]*?\n\}/);
    if (!zeroPiiMatch) {
        fail(rel, 'No se pudo inspeccionar el cuerpo de buildZeroPiiCloudTasksPayload');
        allOk = false;
    } else {
        const fnBody = zeroPiiMatch[0];
        for (const forbidden of ['pdfBuffer', 'extractedText', 'email', 'rut', 'projectName']) {
            if (fnBody.includes(forbidden)) {
                fail(rel, `Campo no Zero-PII detectado en buildZeroPiiCloudTasksPayload: ${forbidden}`);
                allOk = false;
            }
        }
    }

    if (/\bcfg\.nodeEnv\s*===\s*'production'[\s\S]{0,1200}dispatchLocalAsync\s*\(/.test(code)) {
        const prodBlockMatch = code.match(
            /if\s*\(\s*cfg\.nodeEnv\s*===\s*'production'\s*\)\s*\{[\s\S]*?return\s+'CLOUD_TASKS_OIDC';\s*\}\s*catch[\s\S]*?\}\s*\}/
        );
        if (prodBlockMatch && prodBlockMatch[0].includes('dispatchLocalAsync')) {
            fail(rel, 'Fallback local dispatchLocalAsync prohibido en rama de producción');
            allOk = false;
        }
    }

    if (allOk) ok(`${rel} (Zero-PII + CLOUD_TASKS_LOCATION + sin fallback local en prod)`);
}

function checkViteConfig() {
    const rel = 'web/vite.config.ts';
    const content = readRepoFile(rel);
    if (!content) return;

    const code = stripComments(content);
    let allOk = true;

    if (
        !code.includes("'/api/media/blob/tenant/'") ||
        !/handler:\s*['"]NetworkOnly['"]/.test(code)
    ) {
        fail(rel, "Falta regla Workbox NetworkOnly cubriendo '/api/media/blob/tenant/' y '/api/media/cas/'");
        allOk = false;
    } else {
        const networkOnlyBlock = code.match(
            /url\.pathname\.startsWith\(['"]\/api\/media\/blob\/tenant\/['"]\)[\s\S]{0,200}handler:\s*['"]NetworkOnly['"]/
        );
        if (!networkOnlyBlock || !networkOnlyBlock[0].includes("'/api/media/cas/'")) {
            fail(rel, "Falta regla Workbox NetworkOnly cubriendo '/api/media/blob/tenant/' y '/api/media/cas/'");
            allOk = false;
        }
    }

    if (/['"]\/api\/media\/blob\/['"]/.test(code)) {
        fail(rel, "No se permite cachear '/api/media/blob/' de forma genérica (riesgo cross-tenant)");
        allOk = false;
    }

    const apiCacheIdx = code.indexOf("cacheName: 'api-cache'");
    if (apiCacheIdx !== -1) {
        const before = code.slice(Math.max(0, apiCacheIdx - 500), apiCacheIdx);
        if (
            !before.includes("!/api/media/blob/tenant/") &&
            !before.includes("!url.pathname.startsWith('/api/media/blob/tenant/')")
        ) {
            fail(rel, "api-cache debe excluir explícitamente '/api/media/blob/tenant/'");
            allOk = false;
        }
        if (
            !before.includes("!url.pathname.startsWith('/api/media/cas/')")
        ) {
            fail(rel, "api-cache debe excluir explícitamente '/api/media/cas/'");
            allOk = false;
        }
    }

    if (allOk) ok(`${rel} (NetworkOnly en blob/tenant y cas, cero fuga cross-tenant)`);
}

function runGcloud(gcloudArgs) {
    return execFileSync('gcloud', gcloudArgs, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

function isAuthError(err) {
    const combined = `${err?.stderr || ''}\n${err?.stdout || ''}\n${err?.message || ''}`;
    return /reauthentication required|gcloud auth login|active account|not logged in|invalid_grant|credential|unauthenticated/i.test(
        combined
    );
}

function sanitizeErrorLine(err) {
    const raw = String(err?.stderr || err?.message || 'Error desconocido')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, 3)
        .join(' | ');
    return raw.replace(/ya29\.[0-9A-Za-z._-]+/g, '[REDACTED_TOKEN]');
}

async function runLiveChecks() {
    let projectNumber = '';
    try {
        projectNumber = runGcloud([
            'projects',
            'describe',
            PROJECT_ID,
            '--format=value(projectNumber)',
        ]).trim();
    } catch (err) {
        if (err?.code === 'ENOENT') {
            console.error('[LIVE] gcloud CLI no está instalado en PATH.');
            process.exit(2);
        }
        if (isAuthError(err)) {
            console.error(
                '[LIVE] Sesión de gcloud no autenticada o expirada. Ejecuta manualmente:\n' +
                    '  gcloud auth login\n' +
                    `  gcloud config set project ${PROJECT_ID}\n` +
                    'Luego reintenta:\n' +
                    '  node scripts/compliance/verify-prod-parity.mjs --live'
            );
            process.exit(2);
        }
        fail('gcloud projects describe', sanitizeErrorLine(err));
        return;
    }

    let serviceUrl = '';
    try {
        const rawSvc = runGcloud([
            'run',
            'services',
            'describe',
            SERVICE_NAME,
            '--project',
            PROJECT_ID,
            '--region',
            RUN_REGION,
            '--format=json',
        ]);
        const svc = JSON.parse(rawSvc);
        serviceUrl = String(svc?.status?.url || '').replace(/\/+$/, '');
        const tpl = svc?.spec?.template?.spec || {};
        const container = tpl?.containers?.[0] || {};
        const envMap = new Map((container.env || []).map((e) => [e.name, e.value]));
        if (Number(tpl.timeoutSeconds) < 900) {
            fail('Cloud Run', `timeoutSeconds=${tpl.timeoutSeconds} (< 900)`);
        }
        if (container?.resources?.limits?.memory !== '4Gi') {
            fail('Cloud Run', `memory=${container?.resources?.limits?.memory} (esperado 4Gi)`);
        }
        if (String(container?.resources?.limits?.cpu) !== '2') {
            fail('Cloud Run', `cpu=${container?.resources?.limits?.cpu} (esperado 2)`);
        }
        const expectedEnv = {
            USE_VERTEX_AI: 'true',
            GCP_LOCATION: RUN_REGION,
            VERTEX_AI_LOCATION: 'global',
            CLOUD_TASKS_LOCATION: TASKS_REGION,
            PDF_INGESTION_QUEUE: 'pdf-ingestion-queue',
        };
        for (const [k, v] of Object.entries(expectedEnv)) {
            if (envMap.get(k) !== v) {
                fail('Cloud Run', `Env ${k}=${envMap.get(k) ?? '<ausente>'} (esperado ${v})`);
            }
        }
        ok(`Cloud Run ${SERVICE_NAME} (${RUN_REGION})`);
    } catch (err) {
        fail('Cloud Run', sanitizeErrorLine(err));
    }

    for (const queue of REQUIRED_QUEUES) {
        try {
            runGcloud([
                'tasks',
                'queues',
                'describe',
                queue,
                '--project',
                PROJECT_ID,
                '--location',
                TASKS_REGION,
                '--format=json',
            ]);
            ok(`Cloud Tasks ${queue} (${TASKS_REGION})`);
        } catch (err) {
            fail(`Cloud Tasks ${queue}`, sanitizeErrorLine(err));
        }
    }

    try {
        const rawBucket = runGcloud([
            'storage',
            'buckets',
            'describe',
            `gs://${STORAGE_BUCKET}`,
            '--format=json',
        ]);
        const bucket = JSON.parse(rawBucket);
        const rules = bucket?.lifecycle_config?.rule || bucket?.lifecycle?.rule || [];
        const hasRule =
            Array.isArray(rules) &&
            rules.some(
                (r) =>
                    r?.action?.type === 'Delete' &&
                    Number(r?.condition?.age) === 1 &&
                    Array.isArray(r?.condition?.matchesPrefix) &&
                    r.condition.matchesPrefix.includes('tmp/pdf-windows/')
            );
        if (!hasRule) {
            fail('GCS Lifecycle', `gs://${STORAGE_BUCKET} carece de regla Delete age=1 tmp/pdf-windows/`);
        } else {
            ok(`GCS Lifecycle gs://${STORAGE_BUCKET}`);
        }
    } catch (err) {
        fail('GCS Lifecycle', sanitizeErrorLine(err));
    }

    if (projectNumber) {
        try {
            const rawIam = runGcloud([
                'storage',
                'buckets',
                'get-iam-policy',
                `gs://${STORAGE_BUCKET}`,
                '--format=json',
            ]);
            const iam = JSON.parse(rawIam);
            const expectedMember = `serviceAccount:service-${projectNumber}@gcp-sa-aiplatform.iam.gserviceaccount.com`;
            const hasViewer =
                Array.isArray(iam?.bindings) &&
                iam.bindings.some(
                    (b) =>
                        b?.role === 'roles/storage.objectViewer' &&
                        Array.isArray(b?.members) &&
                        b.members.includes(expectedMember)
                );
            if (!hasViewer) {
                fail('GCS IAM', `Falta roles/storage.objectViewer para ${expectedMember}`);
            } else {
                ok(`GCS IAM gcp-sa-aiplatform (${projectNumber})`);
            }
        } catch (err) {
            fail('GCS IAM', sanitizeErrorLine(err));
        }
    }

    if (serviceUrl) {
        for (const probePath of ['/health', '/readyz']) {
            try {
                const res = await fetch(`${serviceUrl}${probePath}`, {
                    signal: AbortSignal.timeout(8000),
                });
                if (!res.ok) {
                    fail(`HTTP ${probePath}`, `Status ${res.status} en ${serviceUrl}${probePath}`);
                } else {
                    ok(`HTTP ${probePath} (${res.status})`);
                }
            } catch (err) {
                fail(`HTTP ${probePath}`, sanitizeErrorLine(err));
            }
        }
    }
}

async function main() {
    if (isLive) {
        console.log(`[PARITY] Modo --live (read-only) contra proyecto ${PROJECT_ID}...`);
        await runLiveChecks();
    } else if (isOffline) {
        console.log('[PARITY] Modo --offline (CI determinista)...');
        checkDockerfile();
        checkCloudRunYaml();
        checkGcsLifecycleJson();
        checkFirestoreIndexes();
        checkEnvTs();
        checkResilientAiClient();
        checkPdfIngestionJobService();
        checkViteConfig();
    }

    for (const label of passed) {
        console.log(`  PASS: ${label}`);
    }

    if (violations.length > 0) {
        console.error(`\n[PARITY] ${violations.length} violación(es) detectada(s):`);
        for (const v of violations) {
            console.error(`  FAIL: ${v}`);
        }
        process.exit(1);
    }

    console.log(`\n[PARITY] OK (${passed.length} verificaciones cumplidas, 0 violaciones).`);
    process.exit(0);
}

main().catch((err) => {
    console.error('[PARITY] Error inesperado:', sanitizeErrorLine(err));
    process.exit(1);
});
