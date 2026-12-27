# IncidentIQ v1.3.0 Release Notes

## Overview

IncidentIQ v1.3.0 replaces the fixed investigation sequence with a bounded, tool-using workflow, adds causal analysis, infrastructure events and service objectives, and measures what each part contributes on 84 frozen cases.

Database migrations `002` and `003` are required. `002` only adds tables and columns. `003` clears investigation strategy labels that nothing confirms, and changes no other data.

## What's New

- **Investigation:** a LangGraph workflow with 31 read-only tools, limits on calls, time and cost, competing hypotheses, and a check that can reject them. Every citation must point to collected evidence.
- **Causal analysis:** a graph from calls, logs, changes and infrastructure events ranks the likely origin without a model.
- **Knowledge:** hybrid retrieval that adapts to the question and searches again when the first results are weak. Reviewed incidents can serve as memory.
- **Changes:** releases, rollbacks and configuration changes are recorded and compared with the start of an incident.
- **Infrastructure events:** a separate collector reads Docker, Kubernetes, Terraform, Ansible, Helm, Argo CD, Nginx, PostgreSQL, Redis, Linux and Prometheus alerts through allowlisted fields.
- **Links between events and incidents:** open the incidents and investigations of an infrastructure event, and the events behind an incident. Links come only from stored alerts and collected evidence.
- **Reliability:** service objectives, burn rates and signed webhooks to allowed hosts.
- **Follow-up:** questions about an incident answered from its own evidence, proposed actions that a person must carry out, and editable postmortems.
- **Observability:** optional Prometheus, Loki, Tempo, cAdvisor and exporters.
- **Lab:** bounded failure experiments and six complete demonstrations, one of them in a local Kubernetes cluster. `make demo-recorded` loads 15 real results into a read-only project, without the lab.
- **Evaluation:** seven strategies compared on identical incidents. See [Evaluation Results](../evaluation-results.md).

## Measured Results

On 84 independent cases with `gpt-4.1-mini`:

- Detection found 63 of 68 failures, with no false alert in 16 healthy cases.
- The causal analysis named the right cause and service first in 59 of 68 cases. The agent named the same 59.
- The language model did not find more causes than the causal analysis. Without that analysis it was right in 34 cases.

## Fixes

- The AI engine shares its connections to the model provider. Before, its memory grew with every call until a worker was stopped.
- A release that was already rolled back is no longer blamed for a later incident.
- Simulator logs contain measurements and no longer the name of an injected fault. Evaluation results of earlier releases may be too favourable because of that text.
- Investigations record the strategy that really ran. Before, every one was labelled `agent`. Evaluation results are not affected.
- The severity filter for infrastructure events uses the stored severities.
- Telemetry sent with a project's own `x-ingestion-key` goes to that project. Before, the telemetry adapter used its configured key instead and filed the data under its default project. Check the default project for foreign services if you sent several projects through one adapter.
- An outage of Tempo or Loki no longer costs telemetry. Before, the collector filled its memory with data for them and then refused the data that detection needs.
- The telemetry adapter tells the sender how many records were refused.
- Dependencies with known advisories were updated.

## Known Limitations

- Memory pressure is rarely recognised as a cause: 0 of 4 cases for the agent, 1 of 4 with memory enabled.
- In the Kubernetes demonstration the platform detected the failure and the recovery, but named a failing dependency instead of the defective release.
- Incident memory is available to the agent but was looked up in 1 of 84 cases, so its value is not measured.
- Alerts from before this release do not say which infrastructure events triggered them.
- Engine fixes made after the evaluation were tested, but the 84 cases were not run again. The causal analysis was repeated on the development and validation cases, which were used to build it: 22 of 24 failures detected and 22 of 24 causes named first.
- A single stray error can outrank a measured cause. In one validation case, a leftover cache error came before the slow query that was the real cause.
- All cases come from one simulated shop on one computer. Nothing is claimed about production systems, scale or time saved.
- The Kubernetes lab needs a privileged container on the local machine. See [Infrastructure Lab](../infrastructure-lab.md).
- Toxiproxy cannot simulate packet loss.
- The platform proposes remediation and never runs it.

## Upgrade

1. Back up the database.
2. Apply `infrastructure/migrations/` up to `003`, or run `make migrate`.
3. Rebuild and restart the platform containers.
4. Index the knowledge sources again if the embedding model changes.
