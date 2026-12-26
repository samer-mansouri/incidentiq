#!/usr/bin/env bash
set -euo pipefail

# Runs a real Kubernetes control plane (etcd, API server, scheduler, controller manager) without a node.
# For hosts where kind cannot start, for example because their inotify instances are used up. All containers
# are unprivileged. Without a kubelet nothing is ever started, so this covers scheduling, quota, rollout and
# Helm and Argo CD failures, but not image pulls, probes, crash loops or OOM kills.
# Usage: control-plane.sh <up|down|run|argocd>

ACTION="${1:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
STATE="${LAB_DIR}/state/control-plane"
KUBECONFIG_PATH="${LAB_KUBECONFIG:-${LAB_DIR}/state/kubeconfig}"
NETWORK=incidentiq-lab-control-plane
PORT="${LAB_CONTROL_PLANE_PORT:-64431}"
VERSION=v1.32.0
PARTS=(etcd apiserver scheduler controller-manager argocd-redis argocd-git argocd-repo argocd-controller)
ARGOCD_VERSION=v2.13.3
ARGOCD_SHA256=cfe23fcb976c00c96e5add2f8fd9f70db4390b06c66ec4f391634e49e3ef45e3

name() { echo "incidentiq-lab-$1"; }

start() { # part memory-limit image arguments...
  local part="$1" memory="$2" image="$3"
  shift 3
  docker run -d --name "$(name "$part")" --label incidentiq.lab=true --network "$NETWORK" \
    --user 65532:65532 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp:uid=65532,mode=700 \
    --memory "$memory" --cpus 0.75 "${MOUNTS[@]}" "$image" "$@" >/dev/null
}

kubeconfig() { # file token server
  cat > "$1" <<YAML
apiVersion: v1
kind: Config
clusters: [{name: lab, cluster: {server: "$3", certificate-authority-data: "$(base64 -w0 < "${STATE}/server.crt")"}}]
users: [{name: lab, user: {token: "$2"}}]
contexts: [{name: lab, context: {cluster: lab, user: lab}}]
current-context: lab
YAML
}

down() {
  for part in "${PARTS[@]}"; do
    if [ "$(docker inspect -f '{{index .Config.Labels "incidentiq.lab"}}' "$(name "$part")" 2>/dev/null)" = true ]; then
      docker rm -f "$(name "$part")" >/dev/null
    fi
  done
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  rm -rf "$STATE" "$KUBECONFIG_PATH"
}

up() {
  down
  # The directory is private to its owner. The files are readable because the containers run as another user.
  (umask 077 && mkdir -p "$STATE")
  openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj /CN=incidentiq-lab -keyout "${STATE}/server.key" -out "${STATE}/server.crt" \
    -addext "subjectAltName=DNS:$(name apiserver),IP:127.0.0.1" 2>/dev/null
  openssl genrsa -out "${STATE}/accounts.key" 2048 2>/dev/null
  local admin scheduler manager argocd
  admin="$(openssl rand -hex 24)"; scheduler="$(openssl rand -hex 24)"; manager="$(openssl rand -hex 24)"; argocd="$(openssl rand -hex 24)"
  printf '%s\n' "${admin},lab-admin,1,system:masters" "${scheduler},system:kube-scheduler,2" "${manager},system:kube-controller-manager,3" "${argocd},lab-argocd,4,system:masters" > "${STATE}/tokens.csv"
  kubeconfig "${STATE}/scheduler.yaml" "$scheduler" "https://$(name apiserver):6443"
  kubeconfig "${STATE}/manager.yaml" "$manager" "https://$(name apiserver):6443"
  printf %s "$argocd" > "${STATE}/argocd.token"
  kubeconfig "$KUBECONFIG_PATH" "$admin" "https://127.0.0.1:${PORT}"
  chmod 644 "${STATE}"/*
  chmod 600 "$KUBECONFIG_PATH"

  docker network create --label incidentiq.lab=true --subnet "${LAB_CONTROL_PLANE_SUBNET:-10.213.93.0/24}" "$NETWORK" >/dev/null
  MOUNTS=()
  start etcd 256m registry.k8s.io/etcd:3.5.16-0 etcd --data-dir=/tmp/etcd --listen-client-urls=http://0.0.0.0:2379 \
    --advertise-client-urls="http://$(name etcd):2379"
  # The API server binary carries this file capability and does not start without it.
  MOUNTS=(-p "127.0.0.1:${PORT}:6443" --cap-add NET_BIND_SERVICE)
  for file in server.crt server.key accounts.key tokens.csv; do MOUNTS+=(-v "${STATE}/${file}:/lab/${file}:ro"); done
  start apiserver 768m "registry.k8s.io/kube-apiserver:${VERSION}" kube-apiserver --etcd-servers="http://$(name etcd):2379" \
    --authorization-mode=RBAC --anonymous-auth=false --token-auth-file=/lab/tokens.csv --tls-cert-file=/lab/server.crt \
    --tls-private-key-file=/lab/server.key --service-account-issuer=https://kubernetes.default.svc \
    --service-account-key-file=/lab/accounts.key --service-account-signing-key-file=/lab/accounts.key \
    --service-cluster-ip-range=10.96.0.0/24 --cert-dir=/tmp
  for _ in $(seq 60); do
    kubectl --kubeconfig "$KUBECONFIG_PATH" get --raw=/readyz >/dev/null 2>&1 && break
    sleep 1
  done
  kubectl --kubeconfig "$KUBECONFIG_PATH" get --raw=/readyz >/dev/null
  MOUNTS=(-v "${STATE}/scheduler.yaml:/lab/config:ro")
  start scheduler 128m "registry.k8s.io/kube-scheduler:${VERSION}" kube-scheduler --kubeconfig=/lab/config --leader-elect=false --cert-dir=/tmp
  MOUNTS=(-v "${STATE}/manager.yaml:/lab/config:ro" -v "${STATE}/accounts.key:/lab/accounts.key:ro")
  start controller-manager 256m "registry.k8s.io/kube-controller-manager:${VERSION}" kube-controller-manager --kubeconfig=/lab/config \
    --leader-elect=false --use-service-account-credentials=true --service-account-private-key-file=/lab/accounts.key --cert-dir=/tmp

  kubectl --kubeconfig "$KUBECONFIG_PATH" apply -f "${SCRIPT_DIR}/namespace.yaml" -f "${SCRIPT_DIR}/rbac-readonly.yaml" >/dev/null
  echo "OK: Control plane ${VERSION} is ready at 127.0.0.1:${PORT}."
}

post() { # route
  if [ -n "${COLLECTOR_INBOUND_TOKEN:-}" ]; then
    curl -fsS -X POST "${COLLECTOR_URL:-http://127.0.0.1:4330}/v1/$1" -H "Authorization: Bearer ${COLLECTOR_INBOUND_TOKEN}" \
      -H 'Content-Type: application/json' --data-binary @- >/dev/null
    echo "OK: Posted to /v1/$1"
  else
    cat >/dev/null
  fi
}

run() {
  local k=(kubectl --kubeconfig "$KUBECONFIG_PATH" -n lab) h=(helm --kubeconfig "$KUBECONFIG_PATH" -n lab)
  echo "1/4 A deployment that cannot be scheduled, with a rollout deadline of 20 seconds"
  "${k[@]}" apply -f "${SCRIPT_DIR}/workloads.yaml" >/dev/null
  "${k[@]}" patch deployment storefront --type=merge -p '{"spec":{"progressDeadlineSeconds":20}}' >/dev/null
  "${k[@]}" rollout status deployment/storefront --timeout=60s || echo "  the rollout failed, as expected"
  echo "2/4 A quota that rejects new pods"
  "${k[@]}" create quota lab-pods --hard=pods=1 --dry-run=client -o yaml | "${k[@]}" apply -f - >/dev/null
  "${k[@]}" scale deployment ledger --replicas=3 >/dev/null
  sleep 5
  "${k[@]}" get events --field-selector type=Warning -o custom-columns=REASON:.reason,OBJECT:.involvedObject.name,COUNT:.count,MESSAGE:.message
  "${k[@]}" get events -o json | post kubernetes
  echo "3/4 A Helm upgrade that never becomes ready"
  "${k[@]}" delete quota lab-pods >/dev/null
  "${h[@]}" upgrade --install refapp "${LAB_DIR}/helm/reference-app" >/dev/null
  "${h[@]}" upgrade refapp "${LAB_DIR}/helm/reference-app" -f "${LAB_DIR}/helm/reference-app/values-bad-readiness.yaml" --wait --timeout 20s >/dev/null 2>&1 ||
    echo "  the upgrade failed, as expected"
  echo "4/4 Helm rollback"
  "${h[@]}" rollback refapp 1 >/dev/null
  "${h[@]}" history refapp
  # `helm history` does not repeat the release name, so it is added here.
  "${h[@]}" history refapp -o json | jq 'map(. + {name: "refapp", namespace: "lab"})' | post helm
}

# Argo CD's own controller and repository server, against a git daemon in a container.
argocd() {
  local k=(kubectl --kubeconfig "$KUBECONFIG_PATH") manifest="${STATE}/argocd-install.yaml" image="quay.io/argoproj/argocd:${ARGOCD_VERSION}"
  "${LAB_DIR}/argocd/install.sh" --print-checksum >/dev/null
  cp "${LAB_DIR}/state/argocd/core-install-${ARGOCD_VERSION}.yaml" "$manifest"
  echo "${ARGOCD_SHA256}  ${manifest}" | sha256sum --check --quiet
  "${k[@]}" create namespace argocd --dry-run=client -o yaml | "${k[@]}" apply -f - >/dev/null
  # Only the resource types and settings: the workloads of the manifest need a node.
  "${k[@]}" create -f "$manifest" --dry-run=client -o json | jq -s '{apiVersion: "v1", kind: "List", items: map(.items // [.] | .[])}' |
    jq '.items |= map(select(.kind == "CustomResourceDefinition" or .kind == "ConfigMap" or .kind == "Secret") | if .kind == "CustomResourceDefinition" then . else .metadata.namespace = "argocd" end)' |
    "${k[@]}" apply --server-side -f - >/dev/null
  "${k[@]}" -n argocd patch secret argocd-secret --type=merge -p "{\"stringData\":{\"server.secretkey\":\"$(openssl rand -hex 24)\"}}" >/dev/null
  sleep 3 # `wait` fails on a resource type that has no conditions yet.
  "${k[@]}" wait --for=condition=Established crd/applications.argoproj.io crd/appprojects.argoproj.io --timeout=30s >/dev/null

  MOUNTS=()
  start argocd-redis 64m redis:7.2-alpine redis-server --save '' --appendonly no
  MOUNTS=(--network-alias lab-git.lab-argocd.svc.cluster.local -e HOME=/tmp --entrypoint sh)
  start argocd-git 64m "$image" -ec '
    mkdir -p /tmp/work/app && cd /tmp/work
    git config --global user.name lab && git config --global user.email lab@example.invalid
    git init -q -b main && git config daemon.receivepack false && touch .git/git-daemon-export-ok
    printf "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: lab-argocd-sample\n  namespace: lab-argocd\ndata:\n  mode: healthy\n" > app/configmap.yaml
    git add . && git commit -q -m "initial healthy manifest" && ln -s /tmp/work/.git /tmp/lab-repo.git
    exec git daemon --reuseaddr --base-path=/tmp --port=9418 /tmp'
  MOUNTS=(--tmpfs /app/config/gpg/keys:uid=65532 -e HOME=/tmp -e ARGOCD_GPG_ENABLED=false
    # The same files and variables a pod would get.
    -v "${STATE}/argocd.token:/var/run/secrets/kubernetes.io/serviceaccount/token:ro"
    -v "${STATE}/server.crt:/var/run/secrets/kubernetes.io/serviceaccount/ca.crt:ro"
    -e KUBERNETES_SERVICE_HOST="$(name apiserver)" -e KUBERNETES_SERVICE_PORT=6443)
  start argocd-repo 384m "$image" argocd-repo-server --redis "$(name argocd-redis):6379" --disable-tls
  start argocd-controller 512m "$image" argocd-application-controller --namespace=argocd \
    --redis "$(name argocd-redis):6379" --repo-server "$(name argocd-repo):8081" --repo-server-plaintext --status-processors=2 --operation-processors=2

  "${k[@]}" apply -f "${LAB_DIR}/argocd/appproject.yaml" -f "${LAB_DIR}/argocd/application.yaml" >/dev/null
  echo "1/4 First synchronisation"
  sync_application
  echo "2/4 A change made directly in the cluster"
  "${k[@]}" -n lab-argocd patch configmap lab-argocd-sample --type=merge -p '{"data":{"mode":"drifted"}}' >/dev/null
  sleep 8
  report_application
  echo "3/4 A commit the cluster rejects"
  commit 'sed -i "s/name: lab-argocd-sample/name: Not_A_Valid_Name/" app/configmap.yaml && git commit -qam "rename the settings"'
  sync_application
  echo "4/4 The commit is reverted"
  commit 'git revert --no-edit HEAD >/dev/null'
  sync_application
}

commit() { docker exec "$(name argocd-git)" sh -ec "cd /tmp/work && $1"; }

sync_application() {
  kubectl --kubeconfig "$KUBECONFIG_PATH" -n argocd patch application reference-app-argocd --type=merge \
    -p '{"metadata":{"annotations":{"argocd.argoproj.io/refresh":"hard"}},"operation":{"sync":{"revision":"main"}}}' >/dev/null
  sleep 15
  report_application
}

report_application() {
  local app
  app="$(kubectl --kubeconfig "$KUBECONFIG_PATH" -n argocd get application reference-app-argocd -o json)"
  jq -r '"  sync=\(.status.sync.status) health=\(.status.health.status) last operation=\(.status.operationState.phase): \(.status.operationState.message)"' <<<"$app"
  post argocd <<<"$app"
}

case "$ACTION" in
  up | down | run | argocd) "$ACTION" ;;
  *) echo "Usage: $0 <up|down|run|argocd>" >&2; exit 1 ;;
esac
