#!/usr/bin/env bash
set -euo pipefail

# Generates Prometheus file_sd target files so every scraped metric carries iq_project=<uuid>.
# Usage: infrastructure/observability/configure.sh <platform-project-uuid>

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <platform-project-uuid>" >&2
  exit 1
fi

PROJECT_ID="$1"
UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
if [[ ! "$PROJECT_ID" =~ $UUID_RE ]]; then
  echo "ERROR: project ID must be a valid UUID (got: $PROJECT_ID)" >&2
  exit 1
fi

PROJECT_ID="${PROJECT_ID,,}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${SCRIPT_DIR}/generated"
mkdir -p "$OUT_DIR"

write_target() {
  local name="$1"
  local target="$2"
  local tmp_file
  tmp_file="$(mktemp "${OUT_DIR}/.${name}.XXXXXX")"
  cat >"$tmp_file" <<EOF
[
  {
    "targets": ["${target}"],
    "labels": {
      "iq_project": "${PROJECT_ID}"
    }
  }
]
EOF
  chmod 0644 "$tmp_file"
  mv "$tmp_file" "${OUT_DIR}/${name}.json"
}

write_target "cadvisor" "cadvisor:8080"
write_target "postgres" "postgres-exporter:9187"
write_target "redis" "redis-exporter:9121"
write_target "infra-collector" "infra-collector:4330"
write_target "otel-collector" "otel-collector:8888"

echo "OK: Wrote Prometheus file_sd targets for iq_project=${PROJECT_ID} in ${OUT_DIR}"
