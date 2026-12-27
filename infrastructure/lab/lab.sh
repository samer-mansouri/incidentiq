#!/usr/bin/env bash
set -euo pipefail

# Unified CLI for the optional IncidentIQ observability profile and infrastructure lab.
# Usage: infrastructure/lab/lab.sh <preflight|up|run|verify|down> <profile|experiment>
#
# Profiles:    observability | lab | control-plane | k8s | helm | argocd | terraform | ansible
# Experiments: k8s-bad-image | k8s-bad-readiness | k8s-crashloop | k8s-oom |
#              control-plane | control-plane-argocd | helm | argocd | terraform | terraform-fail | ansible | ansible-fail |
#              nginx | linux | pg-slow-query | pg-lock | pg-deadlock | redis-outage |
#              toxiproxy-latency | toxiproxy-timeout | toxiproxy-limit-data | toxiproxy-slow-close
#
# Tools are resolved from ${LAB_TOOLS_DIR}/bin first when LAB_TOOLS_DIR is set.
# Always uses the lab's isolated kubeconfig; never touches existing kube contexts or non-lab resources.

if [ -n "${LAB_TOOLS_DIR:-}" ] && [ -d "${LAB_TOOLS_DIR}/bin" ]; then
  export PATH="${LAB_TOOLS_DIR}/bin:${PATH}"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
STATE_DIR="${SCRIPT_DIR}/state"
export LAB_KUBECONFIG="${LAB_KUBECONFIG:-${STATE_DIR}/kubeconfig}"

COMPOSE_CMD=(
  docker compose
  -p "${COMPOSE_PROJECT_NAME:-incidentiq}"
  -f "${REPO_ROOT}/compose.yaml"
  -f "${REPO_ROOT}/infrastructure/compose/observability.yaml"
  -f "${REPO_ROOT}/infrastructure/compose/lab.yaml"
)

CMD="${1:-}"
TARGET="${2:-}"

if [ -z "$CMD" ] || [ -z "$TARGET" ]; then
  echo "Usage: $0 <preflight|up|run|verify|down> <profile|experiment>" >&2
  exit 1
fi

free_ram_mb() {
  if [ -r /proc/meminfo ]; then
    awk '/MemAvailable:/ { printf "%d\n", $2 / 1024 }' /proc/meminfo
  else
    echo 0
  fi
}

free_disk_gb() {
  df -BG "$REPO_ROOT" | awk 'NR==2 { gsub(/G/, "", $4); print $4 }'
}

check_tool() {
  local name="$1"
  local version_cmd="$2"
  if command -v "$name" >/dev/null 2>&1; then
    local path
    path="$(command -v "$name")"
    local ver
    ver="$($version_cmd 2>/dev/null | head -n 1 || echo "unknown")"
    echo "  [OK]   ${name}: ${path} (${ver})"
    return 0
  fi
  echo "  [MISS] ${name}"
  return 1
}

min_ram_for_profile() {
  case "$1" in
    observability) echo 1600 ;;
    lab)           echo 1024 ;;
    k8s|helm)      echo 2560 ;;
    argocd)        echo 3072 ;;
    terraform)     echo 512 ;;
    ansible)       echo 512 ;;
    *)             echo 1024 ;;
  esac
}

# Counts how many inotify instances containers can still open, up to the given number. The kernel limit
# (fs.inotify.max_user_instances) is shared by every root-owned process on the host, and a cluster node or cAdvisor
# stops with "too many open files" when it is used up.
free_inotify_instances() {
  docker run --rm --network none --memory 64m redis:7.2-alpine sh -c \
    "i=0; while [ \$i -lt $1 ]; do inotifyd - /tmp >/dev/null 2>&1 & i=\$((i+1)); done; sleep 1; pidof inotifyd | wc -w" 2>/dev/null || echo 0
}

check_inotify() {
  local needed="$1" free
  free="$(free_inotify_instances "$needed")"
  if [ "$free" -lt "$needed" ]; then
    echo "  [WARN] Only ${free} of ${needed} needed inotify instances are free (limit $(cat /proc/sys/fs/inotify/max_user_instances)). Stop other containers, or ask the administrator of this host to raise fs.inotify.max_user_instances." >&2
    return 1
  fi
  echo "  [OK] inotify instances: at least ${needed} free"
}

preflight() {
  local profile="$1"
  local min_ram
  min_ram="$(min_ram_for_profile "$profile")"
  local avail_ram
  avail_ram="$(free_ram_mb)"
  local avail_disk
  avail_disk="$(free_disk_gb)"
  local missing=0

  echo "Preflight for profile '${profile}':"
  echo "  RAM available:  ${avail_ram} MiB (recommended minimum: ${min_ram} MiB)"
  echo "  Disk available: ${avail_disk} GiB (recommended minimum: 8 GiB)"

  if [ "$avail_ram" -lt "$min_ram" ]; then
    echo "  [WARN] Free RAM is below recommended minimum for '${profile}'" >&2
    missing=1
  fi
  if [ "$avail_disk" -lt 8 ]; then
    echo "  [WARN] Free disk space is below 8 GiB" >&2
    missing=1
  fi

  check_tool docker "docker --version" || missing=1
  check_tool curl "curl --version" || missing=1
  check_tool jq "jq --version" || missing=1

  case "$profile" in
    k8s)
      check_tool kind "kind version" || missing=1
      check_tool kubectl "kubectl version --client" || missing=1
      ;;
    control-plane)
      check_tool kubectl "kubectl version --client" || missing=1
      check_tool helm "helm version --short" || missing=1
      check_tool openssl "openssl version" || missing=1
      ;;
    helm)
      check_tool kind "kind version" || missing=1
      check_tool kubectl "kubectl version --client" || missing=1
      check_tool helm "helm version --short" || missing=1
      ;;
    argocd)
      check_tool kind "kind version" || missing=1
      check_tool kubectl "kubectl version --client" || missing=1
      ;;
    terraform)
      check_tool terraform "terraform version" || missing=1
      ;;
    ansible)
      check_tool ansible-playbook "ansible-playbook --version" || missing=1
      ;;
    observability|lab)
      check_tool psql "psql --version" || true
      ;;
  esac

  case "$profile" in
    k8s|helm|argocd) check_inotify 40 || missing=1 ;;
    observability) check_inotify 4 || missing=1 ;;
  esac

  if [ "$missing" -ne 0 ]; then
    echo "Preflight reported missing tools or low headroom (see above)." >&2
    return 1
  fi
  echo "OK: Preflight passed for '${profile}'."
}

ensure_kind_cluster() {
  mkdir -p "$STATE_DIR"
  # An own network with a fixed range: a host with many Docker networks has no default range left.
  export KIND_EXPERIMENTAL_DOCKER_NETWORK=incidentiq-lab-kind
  if ! docker network inspect "$KIND_EXPERIMENTAL_DOCKER_NETWORK" >/dev/null 2>&1; then
    docker network create --label incidentiq.lab=true --subnet "${LAB_KIND_SUBNET:-10.213.92.0/24}" "$KIND_EXPERIMENTAL_DOCKER_NETWORK" >/dev/null
  fi
  if ! kind get clusters 2>/dev/null | grep -qx 'incidentiq-lab'; then
    kind create cluster \
      --name incidentiq-lab \
      --config "${SCRIPT_DIR}/kubernetes/kind-config.yaml" \
      --kubeconfig "$LAB_KUBECONFIG" \
      --wait 120s
    # kind sets no limits of its own.
    docker update --memory 3g --memory-swap 3g incidentiq-lab-control-plane >/dev/null
  else
    kind export kubeconfig --name incidentiq-lab --kubeconfig "$LAB_KUBECONFIG"
  fi
  kubectl --kubeconfig "$LAB_KUBECONFIG" apply -f "${SCRIPT_DIR}/kubernetes/namespace.yaml"
  kubectl --kubeconfig "$LAB_KUBECONFIG" apply -f "${SCRIPT_DIR}/kubernetes/rbac-readonly.yaml"
}

up_profile() {
  case "$1" in
    observability)
      if [ ! -f "${REPO_ROOT}/infrastructure/observability/generated/cadvisor.json" ]; then
        echo "ERROR: Run infrastructure/observability/configure.sh <project-uuid> first." >&2
        exit 1
      fi
      "${COMPOSE_CMD[@]}" --profile observability up -d
      ;;
    lab)
      "${COMPOSE_CMD[@]}" --profile lab up -d
      "${SCRIPT_DIR}/toxiproxy/setup-toxiproxy.sh" init || true
      ;;
    k8s|helm)
      ensure_kind_cluster
      if [ -f "${REPO_ROOT}/examples/reference-app/package.json" ]; then
        docker build -f "${SCRIPT_DIR}/images/Dockerfile.reference-app" -t incidentiq-reference-app:lab "$REPO_ROOT"
        kind load docker-image incidentiq-reference-app:lab --name incidentiq-lab
      else
        echo "WARN: examples/reference-app not found in worktree; skipping reference-app image build/load." >&2
      fi
      kubectl --kubeconfig "$LAB_KUBECONFIG" apply -f "${SCRIPT_DIR}/kubernetes/workloads.yaml"
      "${SCRIPT_DIR}/kubernetes/mint-collector-creds.sh"
      ;;
    control-plane)
      "${SCRIPT_DIR}/kubernetes/control-plane.sh" up
      ;;
    argocd)
      ensure_kind_cluster
      "${SCRIPT_DIR}/argocd/install.sh"
      ;;
    terraform)
      "${SCRIPT_DIR}/terraform/run-terraform-experiment.sh" apply
      ;;
    ansible)
      "${SCRIPT_DIR}/ansible/run-ansible-experiment.sh" ok
      ;;
    *)
      echo "ERROR: unknown profile '${1}'" >&2
      exit 1
      ;;
  esac
}

run_experiment() {
  case "$1" in
    k8s-bad-image)       "${SCRIPT_DIR}/kubernetes/run-k8s-experiment.sh" apply bad-image ;;
    k8s-bad-readiness)   "${SCRIPT_DIR}/kubernetes/run-k8s-experiment.sh" apply bad-readiness ;;
    k8s-crashloop)       "${SCRIPT_DIR}/kubernetes/run-k8s-experiment.sh" apply crashloop ;;
    k8s-oom)             "${SCRIPT_DIR}/kubernetes/run-k8s-experiment.sh" apply oom ;;
    k8s-observe)         "${SCRIPT_DIR}/kubernetes/run-k8s-experiment.sh" observe bad-readiness ;;
    k8s-restore)         "${SCRIPT_DIR}/kubernetes/run-k8s-experiment.sh" restore bad-readiness ;;
    control-plane)       "${SCRIPT_DIR}/kubernetes/control-plane.sh" run ;;
    control-plane-argocd) "${SCRIPT_DIR}/kubernetes/control-plane.sh" argocd ;;
    helm)                "${SCRIPT_DIR}/helm/run-helm-experiment.sh" ;;
    argocd)              "${SCRIPT_DIR}/argocd/run-argocd-experiment.sh" ;;
    terraform)           "${SCRIPT_DIR}/terraform/run-terraform-experiment.sh" apply ;;
    terraform-fail)      "${SCRIPT_DIR}/terraform/run-terraform-experiment.sh" fail ;;
    ansible)             "${SCRIPT_DIR}/ansible/run-ansible-experiment.sh" ok ;;
    ansible-fail)        "${SCRIPT_DIR}/ansible/run-ansible-experiment.sh" fail ;;
    nginx)               "${SCRIPT_DIR}/nginx/run-nginx-experiment.sh" ;;
    linux)               "${SCRIPT_DIR}/linux/run-linux-experiment.sh" ;;
    pg-slow-query)       "${SCRIPT_DIR}/data/pg-contention.sh" slow-query ;;
    pg-lock)             "${SCRIPT_DIR}/data/pg-contention.sh" lock ;;
    pg-deadlock)         "${SCRIPT_DIR}/data/pg-contention.sh" deadlock ;;
    redis-outage)        "${SCRIPT_DIR}/data/redis-outage.sh" bounce ;;
    toxiproxy-latency)    "${SCRIPT_DIR}/toxiproxy/setup-toxiproxy.sh" latency ;;
    toxiproxy-timeout)    "${SCRIPT_DIR}/toxiproxy/setup-toxiproxy.sh" timeout ;;
    toxiproxy-limit-data) "${SCRIPT_DIR}/toxiproxy/setup-toxiproxy.sh" limit_data ;;
    toxiproxy-slow-close) "${SCRIPT_DIR}/toxiproxy/setup-toxiproxy.sh" slow_close ;;
    toxiproxy-reset)      "${SCRIPT_DIR}/toxiproxy/setup-toxiproxy.sh" reset ;;
    *)
      echo "ERROR: unknown experiment '${1}'" >&2
      exit 1
      ;;
  esac
}

verify_profile() {
  case "$1" in
    observability)
      curl -fsS "http://127.0.0.1:${PROMETHEUS_PORT:-9090}/-/ready" >/dev/null
      echo "  [OK] prometheus ready"
      curl -fsS "http://127.0.0.1:${LOKI_PORT:-3100}/ready" >/dev/null
      echo "  [OK] loki ready"
      curl -fsS "http://127.0.0.1:${TEMPO_PORT:-3200}/ready" >/dev/null
      echo "  [OK] tempo ready"
      curl -fsS "http://127.0.0.1:${COLLECTOR_PORT:-4330}/health" >/dev/null
      echo "  [OK] infra-collector healthy"
      curl -fsS "http://127.0.0.1:${CADVISOR_PORT:-8085}/healthz" >/dev/null
      echo "  [OK] cadvisor healthy"
      ;;
    lab)
      curl -fsS "http://127.0.0.1:${LAB_NGINX_PORT:-4180}/nginx-health" >/dev/null
      echo "  [OK] lab-nginx healthy"
      curl -fsS "http://127.0.0.1:${TOXIPROXY_API_PORT:-8474}/version" >/dev/null
      echo "  [OK] toxiproxy reachable"
      docker exec "${LAB_CONTAINER_PREFIX:-incidentiq}-lab-redis-cache" redis-cli ping | grep -qx PONG
      echo "  [OK] lab-redis-cache healthy"
      ;;
    k8s|helm|argocd)
      kubectl --kubeconfig "$LAB_KUBECONFIG" get nodes
      kubectl --kubeconfig "$LAB_KUBECONFIG" get pods -n lab
      ;;
    *)
      echo "ERROR: verify not defined for '${1}'" >&2
      exit 1
      ;;
  esac
}

down_profile() {
  case "$1" in
    observability)
      "${COMPOSE_CMD[@]}" --profile observability stop prometheus loki tempo cadvisor postgres-exporter redis-exporter docker-socket-proxy infra-collector otel-collector
      "${COMPOSE_CMD[@]}" --profile observability rm -f prometheus loki tempo cadvisor postgres-exporter redis-exporter docker-socket-proxy infra-collector otel-collector
      ;;
    lab)
      "${COMPOSE_CMD[@]}" --profile lab stop toxiproxy lab-nginx lab-linux lab-redis-cache
      "${COMPOSE_CMD[@]}" --profile lab rm -f toxiproxy lab-nginx lab-linux lab-redis-cache
      ;;
    k8s|helm|argocd)
      if kind get clusters 2>/dev/null | grep -qx 'incidentiq-lab'; then
        kind delete cluster --name incidentiq-lab
      fi
      docker network rm incidentiq-lab-kind >/dev/null 2>&1 || true
      rm -rf "${STATE_DIR}/kubeconfig" "${STATE_DIR}/k8s" "${STATE_DIR}/argocd"
      ;;
    control-plane)
      "${SCRIPT_DIR}/kubernetes/control-plane.sh" down
      ;;
    terraform)
      "${SCRIPT_DIR}/terraform/run-terraform-experiment.sh" destroy
      ;;
    ansible)
      "${SCRIPT_DIR}/ansible/run-ansible-experiment.sh" down
      ;;
    *)
      echo "ERROR: unknown profile '${1}'" >&2
      exit 1
      ;;
  esac
}

case "$CMD" in
  preflight) preflight "$TARGET" ;;
  up)        up_profile "$TARGET" ;;
  run)       run_experiment "$TARGET" ;;
  verify)    verify_profile "$TARGET" ;;
  down)      down_profile "$TARGET" ;;
  *)
    echo "ERROR: unknown command '${CMD}' (expected preflight|up|run|verify|down)" >&2
    exit 1
    ;;
esac
