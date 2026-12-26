#!/usr/bin/env bash
set -euo pipefail

# Installs pinned Argo CD core (headless) into namespace argocd on the lab kind cluster.
# Requires ARGOCD_MANIFEST_SHA256 to verify the downloaded manifest before applying.
# Run with --print-checksum once if you need to inspect and pin the digest explicitly.

ARGOCD_VERSION="v2.13.3"
MANIFEST_URL="https://raw.githubusercontent.com/argoproj/argo-cd/${ARGOCD_VERSION}/manifests/core-install.yaml"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
KUBECONFIG_PATH="${LAB_KUBECONFIG:-${LAB_DIR}/state/kubeconfig}"
CACHE_DIR="${LAB_DIR}/state/argocd"
MANIFEST_FILE="${CACHE_DIR}/core-install-${ARGOCD_VERSION}.yaml"

mkdir -p "$CACHE_DIR"

if [ ! -f "$MANIFEST_FILE" ]; then
  curl -fsSL "$MANIFEST_URL" -o "$MANIFEST_FILE"
fi

ACTUAL_SHA="$(sha256sum "$MANIFEST_FILE" | awk '{print $1}')"

if [ "${1:-}" = "--print-checksum" ]; then
  echo "$ACTUAL_SHA  $MANIFEST_FILE"
  echo "Set ARGOCD_MANIFEST_SHA256=${ACTUAL_SHA} and re-run without --print-checksum."
  exit 0
fi

EXPECTED_SHA="${ARGOCD_MANIFEST_SHA256:-}"
if [ -z "$EXPECTED_SHA" ]; then
  echo "ERROR: ARGOCD_MANIFEST_SHA256 is required to verify ${MANIFEST_URL}" >&2
  echo "Downloaded file digest: ${ACTUAL_SHA}" >&2
  echo "Re-run with: ARGOCD_MANIFEST_SHA256=${ACTUAL_SHA} $0" >&2
  exit 1
fi

if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "ERROR: checksum mismatch for ${MANIFEST_FILE} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})" >&2
  exit 1
fi

if [ ! -f "$KUBECONFIG_PATH" ]; then
  echo "ERROR: lab kubeconfig not found at ${KUBECONFIG_PATH}" >&2
  exit 1
fi

K=(kubectl --kubeconfig "$KUBECONFIG_PATH")
"${K[@]}" create namespace argocd --dry-run=client -o yaml | "${K[@]}" apply -f -
"${K[@]}" label namespace argocd incidentiq.lab=true --overwrite
"${K[@]}" apply -n argocd --server-side --force-conflicts -f "$MANIFEST_FILE"
"${K[@]}" apply -f "${SCRIPT_DIR}/appproject.yaml"
"${K[@]}" -n argocd rollout status deployment/argocd-applicationset-controller --timeout=120s || true
"${K[@]}" -n argocd wait --for=condition=Ready pods -l app.kubernetes.io/name=argocd-repo-server --timeout=120s
echo "OK: Argo CD core ${ARGOCD_VERSION} installed and AppProject incidentiq-lab applied."
