# Infrastructure Lab and Optional Observability Profile

This guide describes the optional observability stack (`infrastructure/compose/observability.yaml`) and the disposable infrastructure lab (`infrastructure/compose/lab.yaml`, `infrastructure/lab/`). The baseline `compose.yaml` (`lightweight.yaml`) runs without either profile.

## Host Budget and Safety Rules

- Designed for a single host with roughly 8 CPU threads and ~5 GB free RAM. Run one heavy profile at a time (for example, stop the `k8s`/`argocd` cluster when idle).
- Every container defines `mem_limit`, `cpus`, `security_opt: ["no-new-privileges:true"]`, and binds published ports to `127.0.0.1` only. No container of the Compose profiles runs with `privileged: true`. The one exception in this lab is the kind node of the `k8s`, `helm` and `argocd` profiles: kind cannot run otherwise, and such a container has nearly full access to the host. Start those profiles only on a machine where that is acceptable and remove them with `lab.sh down k8s`, or use `control-plane`, which needs no privileges.
- Lab resources carry the label `incidentiq.lab=true`, use container names prefixed with `incidentiq-`, and join the existing `incidentiq_net` bridge network (except `docker-socket-proxy`, which sits on the internal-only `incidentiq_docker_proxy` network).
- Scripts use `bash` with `set -euo pipefail`, bounded timeouts, and label-scoped cleanup. They never run `docker system prune`, never alter host packages, and always pass `--kubeconfig` pointing at `infrastructure/lab/state/kubeconfig`.

## Pinned Images and Tool Versions

| Component | Version / Image |
|---|---|
| Prometheus | `prom/prometheus:v2.55.1` |
| Loki | `grafana/loki:3.3.0` |
| Tempo | `grafana/tempo:2.6.1` |
| cAdvisor | `gcr.io/cadvisor/cadvisor:v0.49.2` |
| PostgreSQL exporter | `prometheuscommunity/postgres-exporter:v0.16.0` |
| Redis exporter | `oliver006/redis_exporter:v1.66.0-alpine` |
| Docker socket proxy | `tecnativa/docker-socket-proxy:0.3.0` (pinned by digest) |
| OpenTelemetry Collector | `otel/opentelemetry-collector-contrib:0.118.0` |
| Toxiproxy | `ghcr.io/shopify/toxiproxy:2.12.0` |
| Lab Nginx | `nginx:1.27.3-alpine` |
| Lab Linux base | `debian:12.8-slim` |
| Lab Redis cache | `redis:7.4.1-alpine` |
| Reference app runtime | `node:22.12.0-alpine` |
| kind node | `kindest/node:v1.32.0` |
| Argo CD core | `v2.13.3` |
| Git daemon for Argo CD | the git inside the Argo CD image |
| Terraform Docker provider | `kreuzwerker/docker` `3.0.2` (Terraform `>= 1.9.0, < 2.0.0`) |
| Ansible collections | `community.docker` (e.g. `3.13.0`), `ansible.posix` (e.g. `1.6.2`) |

Tools are resolved from `${LAB_TOOLS_DIR}/bin` first when `LAB_TOOLS_DIR` is set.

## Profiles and Memory Limits

### `observability` (`infrastructure/compose/observability.yaml`)

Starts Prometheus (24h / 512 MB TSDB retention), Loki (24h retention, TSDB v13, native OTLP HTTP endpoint `/otlp`), Tempo (24h block retention, OTLP gRPC/HTTP), cAdvisor (read-only minimal mounts, `incidentiq` containers only), `postgres-exporter`, `redis-exporter`, `docker-socket-proxy` (`CONTAINERS=1`, `EVENTS=1`, `POST=0`), `infra-collector`, and overlays `otel-collector` to export logs to Loki and traces to Tempo in addition to `telemetry-adapter`.

| Container | `mem_limit` | `cpus` | Published Port (`127.0.0.1`) |
|---|---:|---:|---|
| `incidentiq-prometheus` | `320m` | `0.5` | `9090` |
| `incidentiq-loki` | `320m` | `0.5` | `3100` |
| `incidentiq-tempo` | `256m` | `0.5` | `3200` |
| `incidentiq-cadvisor` | `192m` | `0.5` | `8085` |
| `incidentiq-postgres-exporter` | `48m` | `0.25` | `9187` |
| `incidentiq-redis-exporter` | `48m` | `0.25` | `9121` |
| `incidentiq-docker-socket-proxy` | `32m` | `0.25` | *(internal only)* |
| `incidentiq-infra-collector` | `128m` | `0.5` | `4330` |

Configured container limits total `1344m` (under 1.4 GB). `otel-collector` keeps its `256m` / `0.5` CPU limit from `lightweight.yaml`.

### `lab` (`infrastructure/compose/lab.yaml` + `toxiproxy` in `observability.yaml`)

| Container | `mem_limit` | `cpus` | Published Port (`127.0.0.1`) | Purpose |
|---|---:|---:|---|---|
| `incidentiq-toxiproxy` | `64m` | `0.25` | `8474`, `14103` | Proxy between `sim-order` and `sim-payment` |
| `incidentiq-lab-nginx` | `64m` | `0.25` | `4180` | Reverse proxy in front of `sim-gateway` writing JSON access/error logs |
| `incidentiq-lab-linux` | `64m` | `0.25` | *(none)* | Supervised Debian process writing journald-style JSON lines |
| `incidentiq-lab-redis-cache` | `64m` | `0.25` | `6380` | Disposable session-cache Redis for outage drills |

### `k8s`, `helm`, `argocd`, `terraform`, `ansible`

- `k8s` / `helm`: Single-node kind cluster `incidentiq-lab` (API server bound to `127.0.0.1:64430`), namespaces `lab` and `lab-argocd`, read-only `ServiceAccount` + `Role` (`get`/`list`/`watch` on `pods`, `events`, `deployments`, `replicasets`), and the `storefront` + `ledger` reference workload (`infrastructure/lab/images/Dockerfile.reference-app`).
- `control-plane`: The real etcd, API server, scheduler and controller manager of Kubernetes 1.32 as unprivileged containers without a node (API server on `127.0.0.1:64431`). Use it when kind cannot start, for example because the host has no inotify instances left. `run control-plane` produces an unschedulable deployment, a rollout past its deadline, a quota rejection, a failed Helm upgrade and a Helm rollback. `run control-plane-argocd` adds Argo CD's own controller and produces drift, a rejected sync and a recovery. No container is ever started by this cluster, so image pull errors, failing probes, crash loops and OOM kills need `k8s`.
- `argocd`: Headless Argo CD core (`v2.13.3`) restricted by `AppProject/incidentiq-lab` strictly to namespace `lab-argocd`, syncing from an in-cluster `git://` daemon.
- `terraform`: Creates and destroys one `incidentiq.lab=true` Docker network and container using pinned `kreuzwerker/docker` `3.0.2`. State lives in git-ignored `infrastructure/lab/state/terraform/` and is never posted to the collector.
- `ansible`: Manages one disposable Debian container (`incidentiq-lab-ansible`) via `community.docker.docker` (no SSH daemon) and posts `ansible.posix.json` callback output to `/v1/ansible`.

## Prerequisites and Setup

1. Generate Prometheus `file_sd` target files carrying `iq_project=<platform-project-uuid>` (written to git-ignored `infrastructure/observability/generated/`):
   ```bash
   ./infrastructure/observability/configure.sh <platform-project-uuid>
   ```
2. Create the dedicated read-only PostgreSQL monitoring login (`pg_monitor` + `pg_read_all_stats`, `CONNECTION LIMIT 3`):
   ```bash
   export POSTGRES_ADMIN_DSN="postgresql://<admin>@127.0.0.1:5432/incidentiq"
   export IQ_MONITOR_PASSWORD="<generated-password>"
   ./infrastructure/observability/setup-pg-monitor.sh
   export POSTGRES_EXPORTER_DSN="postgresql://iq_monitor:${IQ_MONITOR_PASSWORD}@postgres:5432/incidentiq?sslmode=disable"
   ```
3. Provide collector credentials via environment (never committed):
   ```bash
   export COLLECTOR_INBOUND_TOKEN="<generated-bearer-token>"
   export SOURCE_KEYS='{"docker":"<key>","kubernetes":"<key>","helm":"<key>","argocd":"<key>","terraform":"<key>","ansible":"<key>","nginx":"<key>","linux":"<key>","deployment":"<key>"}'
   ```
   Optional: to tail `lab-nginx` logs directly from the shared volume, set `NGINX_LOG_FILES=/var/log/nginx/lab-access.log,/var/log/nginx/lab-error.log`.
4. Ensure `examples/reference-app` is present in the repository root before building `Dockerfile.reference-app` for `k8s`/`helm` profiles.
5. For Argo CD, inspect and pin the manifest SHA-256 once before installing:
   ```bash
   ./infrastructure/lab/argocd/install.sh --print-checksum
   export ARGOCD_MANIFEST_SHA256="<sha256-from-above>"
   ```
6. For Ansible, install collections if absent:
   ```bash
   ansible-galaxy collection install community.docker:==3.13.0 ansible.posix:==1.6.2
   ```

## Containers That Are Not Monitored

The collector ignores containers with the label `incidentiq.monitored=false`. The observability containers carry it, so that a busy Prometheus does not open an incident in the project it observes. Watch those containers with `docker stats` instead.

## Commands

```bash
# Preflight checks (RAM, disk, tools and versions)
./infrastructure/lab/lab.sh preflight observability
./infrastructure/lab/lab.sh preflight lab
./infrastructure/lab/lab.sh preflight k8s
./infrastructure/lab/lab.sh preflight helm
./infrastructure/lab/lab.sh preflight argocd
./infrastructure/lab/lab.sh preflight terraform
./infrastructure/lab/lab.sh preflight ansible

# Start and verify profiles
./infrastructure/lab/lab.sh up observability
./infrastructure/lab/lab.sh verify observability

./infrastructure/lab/lab.sh up lab
./infrastructure/lab/lab.sh verify lab

./infrastructure/lab/lab.sh up k8s                 # needs free inotify instances, see preflight
./infrastructure/lab/lab.sh verify k8s

./infrastructure/lab/lab.sh up control-plane       # Kubernetes without a node
./infrastructure/lab/lab.sh run control-plane
./infrastructure/lab/lab.sh run control-plane-argocd

# Run experiments
./infrastructure/lab/lab.sh run k8s-bad-image      # or k8s-bad-readiness | k8s-crashloop | k8s-oom
./infrastructure/lab/lab.sh run k8s-observe
./infrastructure/lab/lab.sh run k8s-restore
./infrastructure/lab/lab.sh run helm
./infrastructure/lab/lab.sh run argocd
./infrastructure/lab/lab.sh run terraform          # or terraform-fail
./infrastructure/lab/lab.sh run ansible            # or ansible-fail
./infrastructure/lab/lab.sh run nginx
./infrastructure/lab/lab.sh run linux
export DATABASE_URL_SIMULATION="postgresql://iq_sim:<password>@127.0.0.1:5432/incidentiq?options=-csearch_path%3Dsimulation"
./infrastructure/lab/lab.sh run pg-slow-query      # or pg-lock | pg-deadlock
./infrastructure/lab/lab.sh run redis-outage
./infrastructure/lab/lab.sh run toxiproxy-latency  # or timeout | limit-data | slow-close | reset

# Mint a short-lived Kubernetes collector token and CA file (mode 0600, git-ignored), then let the collector read the cluster
./infrastructure/lab/kubernetes/mint-collector-creds.sh
docker compose -f compose.yaml -f infrastructure/compose/observability.yaml -f infrastructure/compose/lab-kubernetes.yaml \
  --profile observability up -d infra-collector
```

To route `sim-order` through Toxiproxy, start `sim-order` with `PAYMENT_SERVICE_URL=http://toxiproxy:14103`.

## Cleanup

Each `down` target stops/removes only its own labelled containers, the named `incidentiq-lab` kind cluster, Terraform lab state resources, or disposable `incidentiq-lab-ansible` container:

```bash
./infrastructure/lab/lab.sh down lab
./infrastructure/lab/lab.sh down observability
./infrastructure/lab/lab.sh down k8s
./infrastructure/lab/lab.sh down control-plane
./infrastructure/lab/lab.sh down terraform
./infrastructure/lab/lab.sh down ansible
```

## What Is Genuine vs Out of Scope

- **Genuine**: Real Prometheus/Loki/Tempo/cAdvisor/exporters scraping with `iq_project` label isolation; real `docker-socket-proxy` read-only filtering; a real Kubernetes control plane with scheduling, rollout and quota failures, Helm upgrade failure and rollback, Argo CD drift, rejected sync and recovery; a kind cluster for probes, OOM kills, `CrashLoopBackOff` and `ErrImagePull`; Terraform Docker provider plans/applies/failures, Ansible `community.docker` playbook runs including `no_log: true`, Nginx JSON access and `connect() failed` error logs, PostgreSQL lock waits/slow query/SQLSTATE `40P01` deadlock in the `simulation` schema, separate Redis outage, and Toxiproxy `latency`/`timeout`/`limit_data`/`slow_close` toxics.
- **Simulated or limited**:
  - `incidentiq-lab-linux` uses a small bash supervisor writing journald-shaped JSON lines; it is **not** `systemd` or `journald`.
  - Toxiproxy does **not** simulate packet loss; only `latency`, `limit_data`, `timeout`, and `slow_close` are configured.
  - Argo CD runs in headless core mode without `argocd-server` / Web UI.
  - cAdvisor runs unprivileged (no `privileged: true`); on hosts with strict cgroups v2, SELinux, or AppArmor policies, some container metrics may be restricted.
  - Loki, Tempo, `postgres-exporter`, and Toxiproxy images omit shells/HTTP clients, so container-level healthchecks are intentionally omitted for those four services.

## Measured Resource Usage

Working memory reported by `docker stats` on a host with 32 GB of memory. One reading per profile after its experiments, not a peak.

| Profile | Containers | Memory in use (MiB) | Sum of limits (MiB) |
|---|---:|---:|---:|
| `lab` | 4 | 23 | 256 |
| `control-plane` | 4 | 552 | 1408 |
| `control-plane-argocd` (in addition) | 4 | 154 | 1024 |
| `observability` | 8 | 437 | 1344 |
| `k8s` with two small applications | 1 | 1063 | 3072 |

The kind node also needs about 40 free inotify instances. Hosts with much other software reach the usual limit of 128 per user, and the node then stops with "too many open files". The preflight check reports this. An administrator can raise `fs.inotify.max_user_instances`.
