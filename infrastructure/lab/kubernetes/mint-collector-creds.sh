#!/usr/bin/env bash
set -euo pipefail

# Mints a short-lived ServiceAccount token and CA file for infra-collector.
# Writes strictly to git-ignored infrastructure/lab/state/k8s/ with mode 0600.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
KUBECONFIG_PATH="${LAB_KUBECONFIG:-${LAB_DIR}/state/kubeconfig}"
OUT_DIR="${LAB_DIR}/state/k8s"
DURATION="${KUBE_TOKEN_DURATION:-1h}"

if [ ! -f "$KUBECONFIG_PATH" ]; then
  echo "ERROR: lab kubeconfig not found at ${KUBECONFIG_PATH}" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
chmod 0700 "$OUT_DIR"

TOKEN_FILE="${OUT_DIR}/collector.token"
CA_FILE="${OUT_DIR}/ca.crt"

umask 077
kubectl --kubeconfig "$KUBECONFIG_PATH" -n lab create token incidentiq-collector --duration="$DURATION" >"$TOKEN_FILE"
kubectl --kubeconfig "$KUBECONFIG_PATH" config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' \
  | base64 -d >"$CA_FILE"
chmod 0600 "$TOKEN_FILE" "$CA_FILE"

API_SERVER="$(kubectl --kubeconfig "$KUBECONFIG_PATH" config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
echo "OK: Wrote short-lived collector credentials (${DURATION}) to ${OUT_DIR}"
echo "  KUBE_API_URL=${API_SERVER}"
echo "  KUBE_TOKEN_FILE=${TOKEN_FILE}"
echo "  KUBE_CA_FILE=${CA_FILE}"
echo "  KUBE_NAMESPACES=lab,lab-argocd"
