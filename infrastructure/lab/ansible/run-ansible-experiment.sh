#!/usr/bin/env bash
set -euo pipefail

# Manages a single disposable Debian container (label incidentiq.lab=true), runs Ansible over
# community.docker.docker (no SSH), and posts ansible.posix.json stdout to /v1/ansible.
# Requires collections: community.docker (e.g. 3.13.0) and ansible.posix (e.g. 1.6.2).
# Usage: run-ansible-experiment.sh <ok|fail|down>

MODE="${1:-ok}"
CONTAINER="incidentiq-lab-ansible"
IMAGE="debian:12.8-slim"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COLLECTOR_URL="${COLLECTOR_URL:-http://127.0.0.1:4330}"

if [ "$MODE" = "down" ]; then
  if docker inspect -f '{{index .Config.Labels "incidentiq.lab"}}' "$CONTAINER" 2>/dev/null | grep -qx 'true'; then
    docker rm -f "$CONTAINER" >/dev/null
    echo "OK: Removed ${CONTAINER}."
  fi
  exit 0
fi

if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
  docker run -d \
    --name "$CONTAINER" \
    --label incidentiq.lab=true \
    --security-opt no-new-privileges:true \
    --memory 128m \
    --cpus 0.5 \
    "$IMAGE" sleep infinity >/dev/null
  docker exec "$CONTAINER" sh -ec 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends python3 nginx >/dev/null && rm -rf /var/lib/apt/lists/*'
fi

case "$MODE" in
  ok)   PLAYBOOK="${SCRIPT_DIR}/playbook.yml" ;;
  fail) PLAYBOOK="${SCRIPT_DIR}/playbook-fail.yml" ;;
  *)
    echo "ERROR: unknown mode '${MODE}' (expected ok|fail|down)" >&2
    exit 1
    ;;
esac

cd "$SCRIPT_DIR"
OUT_JSON="$(mktemp)"
trap 'rm -f "$OUT_JSON"' EXIT

set +e
ANSIBLE_CONFIG="${SCRIPT_DIR}/ansible.cfg" ansible-playbook -i "${SCRIPT_DIR}/inventory.yml" "$PLAYBOOK" >"$OUT_JSON"
RC=$?
set -e

if [ -n "${COLLECTOR_INBOUND_TOKEN:-}" ] && [ -s "$OUT_JSON" ]; then
  curl -fsS -X POST "${COLLECTOR_URL%/}/v1/ansible" \
    -H "Authorization: Bearer ${COLLECTOR_INBOUND_TOKEN}" \
    -H "Content-Type: application/json" \
    --data-binary "@${OUT_JSON}" >/dev/null
  echo "OK: Posted Ansible JSON callback output to ${COLLECTOR_URL%/}/v1/ansible (playbook exit=${RC})"
else
  cat "$OUT_JSON"
fi

if [ "$MODE" = "ok" ] && [ "$RC" -ne 0 ]; then
  exit "$RC"
fi
