# Security Model

## Boundaries

| Boundary | How it is enforced |
|---|---|
| Between projects | Every query filters by `project_id`. Tools take the project from the server-side session, never from a request argument |
| Between database roles | `iq_platform`, `iq_sim` and `iq_bench` each reach one schema. The platform cannot read evaluation labels |
| AI engine | No database credentials, no Docker socket, no cluster credentials. Read-only tools through a token that expires |
| Infrastructure sources | One key per source, bound to one source type, stored as a hash, revocable |
| Telemetry | One revocable key per project, limits on batch size and number of events |
| Users | Access is granted per workspace: a member sees every project of that workspace and none of another. Give a separate workspace to teams that must not see each other. `admin`, `incident_lead` and `engineer` roles. Rotating refresh tokens. Login attempts are limited |

## Untrusted content

Logs, source files, runbooks and model output are all treated as untrusted.

- Evidence reaches the model inside marked blocks, with instructions to ignore commands found there. That is a mitigation, not a guarantee.
- The guarantee comes from what the model can do: it can only name read-only tools from a fixed list, with typed arguments.
- Citations are checked against the evidence that was collected. An invented id is removed and noted.
- Secrets and personal data are redacted before storage, embedding, model calls and export.

## Infrastructure collection

The collector accepts an allowlist of fields. It does not take Terraform state or plan contents, Ansible results marked `no_log`, Kubernetes Secrets, environment variables or authorization headers. Docker is read through a proxy that allows only `GET` requests for containers and events.

## Spending

Each investigation reserves its maximum cost before the first model call. Automatic investigations and conversations have daily limits. A call whose outcome is unknown is charged in full and not repeated.

## Known dependency advisories

`pnpm audit` reports no open high or critical advisories. The remaining moderate ones concern features this project does not use: file type detection, server-sent events and cron schedules.

Some Python advisories are open against `langchain-core`, `langchain-openai`, `langgraph` and `pytest`. They concern loading prompts from files, counting tokens of images behind a URL, restoring checkpoints and temporary test directories. The AI engine does none of these.

## Not covered

- The local installation uses HTTP on `127.0.0.1` and example credentials. Put TLS, a secret store and your own identity provider in front before any shared use.
- Anyone who can write to a project's logs can influence what an investigation reads. Review findings before acting on them.
