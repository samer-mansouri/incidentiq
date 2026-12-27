#!/usr/bin/env bash
set -euo pipefail

# Runs Kubernetes fault experiments on Deployment/storefront in namespace lab.
# Usage: run-k8s-experiment.sh <apply|observe|restore> <bad-image|bad-readiness|crashloop|oom>

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <apply|observe|restore> <bad-image|bad-readiness|crashloop|oom>" >&2
  exit 1
fi

ACTION="$1"
EXPERIMENT="$2"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
KUBECONFIG_PATH="${LAB_KUBECONFIG:-${LAB_DIR}/state/kubeconfig}"
PATCH_FILE="${SCRIPT_DIR}/experiments/${EXPERIMENT}.yaml"

case "$EXPERIMENT" in
  bad-image|bad-readiness|crashloop|oom) ;;
  *)
    echo "ERROR: unknown experiment '${EXPERIMENT}' (expected bad-image|bad-readiness|crashloop|oom)" >&2
    exit 1
    ;;
esac

if [ ! -f "$KUBECONFIG_PATH" ]; then
  echo "ERROR: lab kubeconfig not found at ${KUBECONFIG_PATH}" >&2
  exit 1
fi

K=(kubectl --kubeconfig "$KUBECONFIG_PATH" -n lab)

case "$ACTION" in
  apply)
    "${K[@]}" patch deployment storefront --type=strategic --patch-file "$PATCH_FILE"
    echo "OK: Applied experiment '${EXPERIMENT}' to deployment/storefront in namespace lab."
    ;;
  observe)
    echo "--- Deployments ---"
    "${K[@]}" get deployments -o wide
    echo "--- Pods ---"
    "${K[@]}" get pods -o wide
    echo "--- Recent Events ---"
    "${K[@]}" get events --sort-by=.lastTimestamp | tail -n 20
    if [ -n "${COLLECTOR_URL:-}" ] && [ -n "${COLLECTOR_INBOUND_TOKEN:-}" ]; then
      "${K[@]}" get events -o json | curl -fsS -X POST "${COLLECTOR_URL%/}/v1/kubernetes" \
        -H "Authorization: Bearer ${COLLECTOR_INBOUND_TOKEN}" \
        -H "Content-Type: application/json" \
        --data-binary @- >/dev/null
      echo "OK: Posted Kubernetes events to ${COLLECTOR_URL%/}/v1/kubernetes"
    fi
    ;;
  restore)
    # "apply" keeps fields that a patch added, such as another command, so the manifest replaces the whole object.
    "${K[@]}" replace -f "${SCRIPT_DIR}/workloads.yaml"
    "${K[@]}" rollout status deployment/storefront --timeout=90s
    "${K[@]}" rollout status deployment/ledger --timeout=90s
    echo "OK: Restored storefront and ledger deployments in namespace lab."
    ;;
  *)
    echo "ERROR: unknown action '${ACTION}' (expected apply|observe|restore)" >&2
    exit 1
    ;;
esac
