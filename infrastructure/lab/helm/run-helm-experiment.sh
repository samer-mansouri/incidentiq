#!/usr/bin/env bash
set -euo pipefail

# Runs Helm healthy install -> invalid upgrade (bad readiness probe) -> rollback.
# Posts `helm history -o json` to ${COLLECTOR_URL}/v1/helm when COLLECTOR_INBOUND_TOKEN is set.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
KUBECONFIG_PATH="${LAB_KUBECONFIG:-${LAB_DIR}/state/kubeconfig}"
RELEASE="${HELM_RELEASE:-refapp}"
NAMESPACE="${HELM_NAMESPACE:-lab}"
CHART_DIR="${SCRIPT_DIR}/reference-app"
COLLECTOR_URL="${COLLECTOR_URL:-http://127.0.0.1:4330}"

if [ ! -f "$KUBECONFIG_PATH" ]; then
  echo "ERROR: lab kubeconfig not found at ${KUBECONFIG_PATH}" >&2
  exit 1
fi

H=(helm --kubeconfig "$KUBECONFIG_PATH" -n "$NAMESPACE")

echo "1/4 Installing healthy Helm release '${RELEASE}'..."
"${H[@]}" upgrade --install "$RELEASE" "$CHART_DIR" --create-namespace --wait --timeout 90s

echo "2/4 Upgrading with invalid readiness probe (expected failure)..."
if "${H[@]}" upgrade "$RELEASE" "$CHART_DIR" -f "${CHART_DIR}/values-bad-readiness.yaml" --wait --timeout 60s; then
  echo "WARN: invalid upgrade unexpectedly succeeded" >&2
fi

echo "3/4 Rolling back '${RELEASE}' to revision 1..."
"${H[@]}" rollback "$RELEASE" 1 --wait --timeout 90s

echo "4/4 Reading Helm release history..."
# `helm history` does not repeat the release name, so it is added here.
HISTORY_JSON="$("${H[@]}" history "$RELEASE" -o json | jq --arg name "$RELEASE" --arg ns "$NAMESPACE" 'map(. + {name: $name, namespace: $ns})')"
printf '%s\n' "$HISTORY_JSON"

if [ -n "${COLLECTOR_INBOUND_TOKEN:-}" ]; then
  printf '%s' "$HISTORY_JSON" | curl -fsS -X POST "${COLLECTOR_URL%/}/v1/helm" \
    -H "Authorization: Bearer ${COLLECTOR_INBOUND_TOKEN}" \
    -H "Content-Type: application/json" \
    --data-binary @- >/dev/null
  echo "OK: Posted Helm history to ${COLLECTOR_URL%/}/v1/helm"
else
  echo "INFO: COLLECTOR_INBOUND_TOKEN not set; skipped posting to collector."
fi
