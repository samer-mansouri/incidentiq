#!/usr/bin/env bash
set -euo pipefail

# Triggers a controlled supervised-process exit in incidentiq-lab-linux (NOT systemd).
# Optionally posts the resulting journald-style JSON line to /v1/linux.

COLLECTOR_URL="${COLLECTOR_URL:-http://127.0.0.1:4330}"

docker exec "${LAB_CONTAINER_PREFIX:-incidentiq}-lab-linux" touch /tmp/trigger-failure
sleep 4

LOG_TAIL="$(docker exec "${LAB_CONTAINER_PREFIX:-incidentiq}-lab-linux" tail -n 10 /var/log/incidentiq-linux/journal.jsonl)"
printf '%s\n' "$LOG_TAIL"

if [ -n "${COLLECTOR_INBOUND_TOKEN:-}" ]; then
  printf '%s\n' "$LOG_TAIL" | curl -fsS -X POST "${COLLECTOR_URL%/}/v1/linux" \
    -H "Authorization: Bearer ${COLLECTOR_INBOUND_TOKEN}" \
    -H "Content-Type: application/x-ndjson" \
    --data-binary @- >/dev/null
  echo "OK: Posted journald-style JSON lines to ${COLLECTOR_URL%/}/v1/linux"
fi
