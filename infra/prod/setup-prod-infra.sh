#!/usr/bin/env bash
# MINREPORT — Aprovisionamiento idempotente de infraestructura de producción (Ola P2)
# Uso:
#   ./infra/prod/setup-prod-infra.sh              # Aplica colas, lifecycle GCS e IAM mínimo
#   ./infra/prod/setup-prod-infra.sh --dry-run    # Solo muestra los comandos sin mutar GCP
#
# Variables opcionales:
#   GCP_PROJECT_ID, GCP_LOCATION, CLOUD_TASKS_LOCATION, STORAGE_BUCKET,
#   CLOUD_RUN_SERVICE, WORKER_SA_EMAIL, PROJECT_NUMBER

set -euo pipefail

DRY_RUN="false"
for arg in "$@"; do
    case "$arg" in
        --dry-run|-n)
            DRY_RUN="true"
            ;;
        --help|-h)
            sed -n '2,10p' "$0"
            exit 0
            ;;
        *)
            echo "[ERROR] Argumento no reconocido: $arg (use --dry-run o --help)" >&2
            exit 1
            ;;
    esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIFECYCLE_FILE="${SCRIPT_DIR}/gcs-tmp-lifecycle.json"

PROJECT_ID="${GCP_PROJECT_ID:-minreport-8f2a8}"
RUN_REGION="${GCP_LOCATION:-southamerica-west1}"
TASKS_REGION="${CLOUD_TASKS_LOCATION:-southamerica-east1}"
STORAGE_BUCKET="${STORAGE_BUCKET:-minreport-8f2a8.firebasestorage.app}"
SERVICE_NAME="${CLOUD_RUN_SERVICE:-minreport-api}"
WORKER_SA_EMAIL="${WORKER_SA_EMAIL:-minreport-api-sa@${PROJECT_ID}.iam.gserviceaccount.com}"

if [[ "${TASKS_REGION}" == "southamerica-west1" ]]; then
    echo "[ERROR] CLOUD_TASKS_LOCATION=southamerica-west1 no está soportado por Google Cloud Tasks. Use southamerica-east1." >&2
    exit 1
fi

if [[ ! -f "${LIFECYCLE_FILE}" ]]; then
    echo "[ERROR] No se encontró el archivo lifecycle GCS: ${LIFECYCLE_FILE}" >&2
    exit 1
fi

run_cmd() {
    if [[ "${DRY_RUN}" == "true" ]]; then
        printf '[DRY-RUN]'
        printf ' %q' "$@"
        printf '\n'
    else
        "$@"
    fi
}

ensure_queue() {
    local queue_name="$1"
    local max_concurrent="$2"
    local max_attempts="$3"
    local min_backoff="$4"
    local max_backoff="$5"
    local max_rate="$6"

    if [[ "${DRY_RUN}" == "true" ]]; then
        echo "[DRY-RUN] gcloud tasks queues create|update ${queue_name} --project=${PROJECT_ID} --location=${TASKS_REGION} --max-concurrent-dispatches=${max_concurrent} --max-dispatches-per-second=${max_rate} --max-attempts=${max_attempts} --min-backoff=${min_backoff} --max-backoff=${max_backoff}"
        return 0
    fi

    if gcloud tasks queues describe "${queue_name}" \
        --project="${PROJECT_ID}" \
        --location="${TASKS_REGION}" >/dev/null 2>&1; then
        echo "[TASKS] Actualizando cola existente: ${queue_name} (${TASKS_REGION})"
        gcloud tasks queues update "${queue_name}" \
            --project="${PROJECT_ID}" \
            --location="${TASKS_REGION}" \
            --max-concurrent-dispatches="${max_concurrent}" \
            --max-dispatches-per-second="${max_rate}" \
            --max-attempts="${max_attempts}" \
            --min-backoff="${min_backoff}" \
            --max-backoff="${max_backoff}"
    else
        echo "[TASKS] Creando cola: ${queue_name} (${TASKS_REGION})"
        gcloud tasks queues create "${queue_name}" \
            --project="${PROJECT_ID}" \
            --location="${TASKS_REGION}" \
            --max-concurrent-dispatches="${max_concurrent}" \
            --max-dispatches-per-second="${max_rate}" \
            --max-attempts="${max_attempts}" \
            --min-backoff="${min_backoff}" \
            --max-backoff="${max_backoff}"
    fi
}

echo "[SETUP] Proyecto: ${PROJECT_ID} | Run: ${RUN_REGION} | Tasks: ${TASKS_REGION} | Bucket: gs://${STORAGE_BUCKET} | Dry-run: ${DRY_RUN}"

# 1. Colas dedicadas de Cloud Tasks en southamerica-east1 (payload Zero-PII)
ensure_queue "pdf-ingestion-queue" 5 5 "10s" "300s" 2
ensure_queue "opermaq-hunt-queue" 10 5 "5s" "120s" 5
ensure_queue "supply-whatsapp-queue" 15 5 "5s" "120s" 10

# 2. Lifecycle GCS TTL 24h para ventanas PDF efímeras (tmp/pdf-windows/)
echo "[GCS] Aplicando regla lifecycle TTL 24h desde ${LIFECYCLE_FILE}"
run_cmd gcloud storage buckets update "gs://${STORAGE_BUCKET}" \
    --project="${PROJECT_ID}" \
    --lifecycle-file="${LIFECYCLE_FILE}"

# 3. Resolver PROJECT_NUMBER para binding IAM mínimo de Vertex AI Service Agent
if [[ -n "${PROJECT_NUMBER:-}" ]]; then
    RESOLVED_PROJECT_NUMBER="${PROJECT_NUMBER}"
elif [[ "${DRY_RUN}" == "true" ]]; then
    RESOLVED_PROJECT_NUMBER="<PROJECT_NUMBER>"
else
    RESOLVED_PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)')"
fi

VERTEX_SA="service-${RESOLVED_PROJECT_NUMBER}@gcp-sa-aiplatform.iam.gserviceaccount.com"

# 3b. Materializar de forma idempotente el Service Agent de Vertex AI (si aún no existe)
echo "[IAM] Verificando/creando service identity aiplatform.googleapis.com en ${PROJECT_ID}"
run_cmd gcloud beta services identity create \
    --service="aiplatform.googleapis.com" \
    --project="${PROJECT_ID}"

# 4. IAM mínimo: Vertex AI solo lectura sobre el bucket GCS para gs://tmp/pdf-windows/
echo "[IAM] Otorgando roles/storage.objectViewer a ${VERTEX_SA} sobre gs://${STORAGE_BUCKET}"
run_cmd gcloud storage buckets add-iam-policy-binding "gs://${STORAGE_BUCKET}" \
    --project="${PROJECT_ID}" \
    --member="serviceAccount:${VERTEX_SA}" \
    --role="roles/storage.objectViewer"

# 5. IAM mínimo: Worker Service Account autorizado a invocar Cloud Run minreport-api vía OIDC
echo "[IAM] Otorgando roles/run.invoker a ${WORKER_SA_EMAIL} sobre ${SERVICE_NAME} (${RUN_REGION})"
run_cmd gcloud run services add-iam-policy-binding "${SERVICE_NAME}" \
    --project="${PROJECT_ID}" \
    --region="${RUN_REGION}" \
    --member="serviceAccount:${WORKER_SA_EMAIL}" \
    --role="roles/run.invoker"

# 6. IAM mínimo: Worker Service Account autorizado a encolar tareas en Cloud Tasks
echo "[IAM] Otorgando roles/cloudtasks.enqueuer a ${WORKER_SA_EMAIL} en proyecto ${PROJECT_ID}"
run_cmd gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${WORKER_SA_EMAIL}" \
    --role="roles/cloudtasks.enqueuer" \
    --quiet

# 7. IAM mínimo: Worker Service Account autorizado a actuar como sí misma (firma OIDC Cloud Tasks)
echo "[IAM] Otorgando roles/iam.serviceAccountUser a ${WORKER_SA_EMAIL} sobre sí misma"
run_cmd gcloud iam service-accounts add-iam-policy-binding "${WORKER_SA_EMAIL}" \
    --project="${PROJECT_ID}" \
    --member="serviceAccount:${WORKER_SA_EMAIL}" \
    --role="roles/iam.serviceAccountUser" \
    --quiet

echo "[OK] Aprovisionamiento idempotente completado (dry-run=${DRY_RUN})."
