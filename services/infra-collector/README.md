# @incidentiq/infra-collector

Read-only infrastructure signal collector that normalizes infrastructure events and deployment records against `@incidentiq/contracts` and delivers them to the platform API.

## Endpoints

- `GET /health` — liveness and queue counters
- `GET /metrics` — Prometheus text exposition metrics
- `POST /v1/{terraform,ansible,helm,argocd,alertmanager,deployment,configuration,nginx,postgresql,redis,linux,kubernetes}` — bearer-authenticated receiver (`COLLECTOR_INBOUND_TOKEN`, 1 MiB body limit)

## Delivery

- Events: `POST {PLATFORM_API_URL}/api/v1/infrastructure/events` (`X-Source-Key` scoped per `source_type` via `SOURCE_KEYS`, batched up to 100)
- Deployments: `POST {PLATFORM_API_URL}/api/v1/infrastructure/deployments` (uses `deployment` key, fallback `configuration`)
- Heartbeat: `POST {PLATFORM_API_URL}/api/v1/infrastructure/heartbeat` every 30s per configured source key, with that source type's own queue depth, delivered, dropped, and last error
- Independent bounded in-memory queue per configured source type (default 2000; drops oldest `info` events first)
- 5-minute local deduplication window keyed by `(event_key, event_time)`
- Exponential backoff with jitter and `Retry-After` handling for `429`/`5xx`/network errors; permanent drop without retry on `400`/`401`/`403`

## Configuration

| Variable | Description | Default |
|---|---|---|
| `COLLECTOR_PORT` | HTTP receiver port | `4330` |
| `COLLECTOR_INBOUND_TOKEN` | Required bearer token for receiver routes | *(required)* |
| `PLATFORM_API_URL` | Platform API base URL | `http://127.0.0.1:4000` |
| `SOURCE_KEYS` | JSON object mapping `source_type` to platform `X-Source-Key` credential (`deployment` and `configuration` share a fallback) | `{}` |
| `COLLECTOR_ENVIRONMENT` | `simulation`, `staging`, `development`, or `test` | `simulation` |
| `COLLECTOR_CLUSTER` | Optional cluster label | `""` |
| `COLLECTOR_NAMESPACE` | Default namespace | `""` |
| `COLLECTOR_LABEL_FILTER` | Docker container label filter (`k=v,k2=v2`; required when `DOCKER_API_URL` is set) | `""` |
| `SERVICE_MAP` | JSON map of workload/container/host to service slug | `{}` |
| `DOCKER_API_URL` | Read-only Docker Engine HTTP proxy URL | `""` |
| `KUBE_API_URL` | Kubernetes API server URL | `""` |
| `KUBE_TOKEN_FILE` | Path to bearer token file for Kubernetes API | `""` |
| `KUBE_CA_FILE` | Path to CA bundle for Kubernetes API | `""` |
| `KUBE_NAMESPACES` | Comma-separated namespace allowlist | `""` |
| `NGINX_LOG_FILES` | Comma-separated nginx log paths to tail | `""` |
| `POSTGRES_LOG_FILES` | Comma-separated PostgreSQL log paths to tail | `""` |
| `REDIS_MONITOR_URL` | Redis URL (`redis://` or `rediss://`) for `INFO` polling | `""` |
| `COLLECTOR_LINUX_UNITS` | Comma-separated journald unit allowlist | built-in infra units |
