# Connect Your Own Application

An application needs OpenTelemetry logs or traces over OTLP/HTTP JSON. It does not need an IncidentIQ library. The working example is [`examples/reference-app`](../../examples/reference-app/README.md), and `make demo-external` runs all of these steps.

## 1. Create a project

In the console choose **New project**, or call the API as an administrator:

```bash
curl -X POST http://127.0.0.1:4000/api/v1/projects \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Storefront","slug":"storefront","environment":"development"}'
```

## 2. Register its services

Use the same slug as the `service.name` in your telemetry. Telemetry of an unregistered service is still stored, but it cannot be chosen in filters.

```bash
curl -X POST http://127.0.0.1:4000/api/v1/projects/$PROJECT/services \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"slug":"ledger","display_name":"Ledger","environment":"development"}'
```

## 3. Create an ingestion key

`POST /api/v1/projects/$PROJECT/ingestion-keys` with `{"name":"local"}` returns the key once. Only its hash is stored.

## 4. Route the telemetry

If your exporter can set a header, send the key as `x-ingestion-key` to the adapter. That key always decides the project. The collector does not pass this header on.

Without a header, the adapter picks the key by `service.namespace`, so one adapter can serve several projects:

```bash
export PROJECT_KEYS='{"storefront":"<ingestion key>"}'
```

Point your OpenTelemetry exporter at the adapter (`http://127.0.0.1:4319`) or at the collector (`http://127.0.0.1:4318`) and choose the HTTP JSON protocol.

## 5. What detection needs

| Signal | Fields | Without it |
|---|---|---|
| Server spans | duration, status, `http.response.status_code` | Logs must carry the status code |
| Client spans | `peer.service`, status | No measured call graph, so a failing dependency is harder to separate from its callers |
| Logs | severity, message, `error_code`, `trace_id` | The mechanism behind a failure is often unknown |

A window needs at least 20 requests before an error rate counts, and 5 failed calls before a dependency counts.

## 6. Report deployments

Register a source of type `deployment` in the console under **Infrastructure**, then post a record from your release pipeline:

```bash
curl -X POST http://127.0.0.1:4000/api/v1/infrastructure/deployments \
  -H "X-Source-Key: $SOURCE_KEY" -H 'Content-Type: application/json' \
  -d '{"schema_version":1,"external_key":"ledger-42","service":"ledger","environment":"development",
       "kind":"deploy","revision":"1.4.2","status":"succeeded","started_at":"2026-01-01T10:00:00Z",
       "config_changes":[{"key":"DB_POOL_SIZE","before":"10","after":"2"}]}'
```

Sending the same `external_key` again updates the record. Do not put secrets in `config_changes`.

## 7. Add knowledge

Under **Knowledge**, add runbooks or source files. Investigations cite them by file and line, and only from the project they belong to.

## 8. Set objectives and notifications

Under **Reliability**, define availability or latency objectives. The console reports the error budget and its burn rate over 1, 6 and 24 hours. A fast burn is at least 14.4 times the budget over 1 hour together with 6 times over 6 hours. A slow burn is at least 6 times over 6 hours or 3 times over 24 hours. A period without traffic shows no data, never 100%.

Notifications are plain HTTP POST requests to a webhook. Hosts must be listed in `NOTIFICATION_ALLOWED_HOSTS` (default: `localhost,127.0.0.1`). The worker sends them from its container, where `localhost` is the container itself, so use a host name that the container can reach. Redirects are not followed, and a failed delivery is tried up to 5 times with growing pauses.
