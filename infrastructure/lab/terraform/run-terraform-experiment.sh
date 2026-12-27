#!/usr/bin/env bash
set -euo pipefail

# Runs terraform validate/plan/apply with JSON line output posted to /v1/terraform.
# State and plan files live exclusively under git-ignored infrastructure/lab/state/terraform/
# and are NEVER posted to the collector or committed.
# Usage: run-terraform-experiment.sh <apply|fail|destroy>

MODE="${1:-apply}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
STATE_DIR="${LAB_DIR}/state/terraform"
STATE_FILE="${STATE_DIR}/lab.tfstate"
PLAN_FILE="${STATE_DIR}/lab.tfplan"
COLLECTOR_URL="${COLLECTOR_URL:-http://127.0.0.1:4330}"

mkdir -p "$STATE_DIR"
chmod 0700 "$STATE_DIR"

post_jsonl() {
  local payload_file="$1"
  if [ -n "${COLLECTOR_INBOUND_TOKEN:-}" ] && [ -s "$payload_file" ]; then
    curl -fsS -X POST "${COLLECTOR_URL%/}/v1/terraform" \
      -H "Authorization: Bearer ${COLLECTOR_INBOUND_TOKEN}" \
      -H "Content-Type: application/x-ndjson" \
      --data-binary "@${payload_file}" >/dev/null
    echo "OK: Posted Terraform JSON lines to ${COLLECTOR_URL%/}/v1/terraform"
  fi
}

cd "$SCRIPT_DIR"
terraform init -input=false

LOG_FILE="$(mktemp "${STATE_DIR}/run.XXXXXX.jsonl")"
trap 'rm -f "$LOG_FILE" "$PLAN_FILE"' EXIT

case "$MODE" in
  apply)
    terraform validate -json >"$LOG_FILE"
    terraform plan -json -state="$STATE_FILE" -out="$PLAN_FILE" >>"$LOG_FILE"
    terraform apply -json -auto-approve -state="$STATE_FILE" "$PLAN_FILE" >>"$LOG_FILE"
    post_jsonl "$LOG_FILE"
    ;;
  fail)
    terraform validate -json >"$LOG_FILE"
    if terraform plan -json -var-file="${SCRIPT_DIR}/failing.tfvars" -state="$STATE_FILE" -out="$PLAN_FILE" >>"$LOG_FILE"; then
      terraform apply -json -auto-approve -state="$STATE_FILE" "$PLAN_FILE" >>"$LOG_FILE" || true
    fi
    post_jsonl "$LOG_FILE"
    ;;
  destroy)
    if [ -f "$STATE_FILE" ]; then
      terraform destroy -json -auto-approve -state="$STATE_FILE" >"$LOG_FILE"
      post_jsonl "$LOG_FILE"
    else
      echo "INFO: No Terraform lab state file at ${STATE_FILE}; nothing to destroy."
    fi
    ;;
  *)
    echo "ERROR: unknown mode '${MODE}' (expected apply|fail|destroy)" >&2
    exit 1
    ;;
esac
