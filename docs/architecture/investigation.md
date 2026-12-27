# How an Investigation Works

This page follows one incident from raw telemetry to a reviewed finding, and names the code responsible for each step.

```mermaid
flowchart LR
  subgraph Sources
    A[Applications<br/>OTLP logs and spans]
    I[Docker, Kubernetes, Helm, Argo CD,<br/>Terraform, Ansible, Nginx, Linux]
    M[Prometheus exporters]
  end
  A --> TA[Telemetry adapter] --> API[Platform API]
  I --> IC[Infrastructure collector] --> API
  M --> P[Prometheus] --> API
  API --> PG[(PostgreSQL)]
  PG --> D[Detector<br/>30 s windows]
  D -->|incident| W[Worker]
  W --> E[AI engine<br/>LangGraph]
  E <-->|31 read-only tools| API
  E <--> Q[(Qdrant)]
  E <--> L[OpenAI or fixture]
  E --> R[Cited hypotheses] --> H[Human review]
  H -->|accepted| MEM[Incident memory]
  MEM -.-> E
```

## 1. Detection

The detector (`apps/worker/src/detection`) never calls a language model. It evaluates 30-second windows and waits at least 10 seconds after a window closes so that late events are counted. With the polling interval, evaluation usually happens about 20 seconds after the window ends.

| Rule | Opens an incident when |
|---|---|
| Error rate | at least 10% of 20 or more requests fail with 5xx in two windows in a row |
| Dependency | at least 5 distinct requests fail on one dependency in a window, including a cache failure that a fallback hides |
| Latency | p95 exceeds 1 s, or a multiple of what is normal for this service, in two windows in a row |
| Infrastructure | a container, workload, release, provisioning or automation source reports an error |
| Silence | recorded, not alerted: a service with steady traffic stopped sending. Missing telemetry is never counted as healthy |

Requests come from logs that carry a status code. For applications that report only through OpenTelemetry spans, they come from server spans. A request that logs several lines counts once.

Alerts of services that call each other join one incident. Unrelated services get separate incidents. The fingerprint makes repeated evaluation of the same window harmless. Recovery is recorded after three healthy windows in a row, but only a person closes an incident.

## 2. Investigation

The AI engine runs a fixed graph of stages (`services/ai-engine/app/agent.py`). The language model chooses what to look at and proposes explanations. The code decides what may be called, what counts as evidence and what is kept.

| Stage | What happens |
|---|---|
| Context | Loads the incident scope and the tool catalogue |
| Initial evidence | Metrics, detector windows, warnings, call graph, deployments, configuration changes and container events |
| Planning | The model proposes up to 6 further calls, including one that could disprove its favourite explanation |
| Tool selection | Unknown tools, unknown arguments and repeated calls are refused and recorded |
| Additional retrieval | Runs the calls and any knowledge search |
| Causal analysis | Ranks origins without a model (next section) |
| Hypotheses | The model writes competing hypotheses that cite evidence ids |
| Supporting checks | Each hypothesis is tested against the measurements |
| Contradictions | A contradicted hypothesis is rejected with the reason |
| Refinement | One more round when the checks and the model disagree |
| Final validation | Removes citations of evidence that was never collected |
| Report | Validates the result against the JSON Schema contract, or abstains |

Every run has limits on tool calls, generations, tokens, time and money. Reaching one ends the run with what was found and a note that says so. Each tool call, decision and refusal is stored with its duration and can be read in the console.

## 3. Causal analysis

`services/ai-engine/app/causal.py` works on the calls that traces actually recorded. An edge that is only declared is drawn dashed and never used as proof.

1. Find services that failed, slowed down or went silent, compared with the period before the incident began. The start is measured, because an alert is later than the failure it reports.
2. Follow failing and slow calls down to the deepest service that explains them. Its callers become symptoms.
3. Use logs, resource metrics and infrastructure events to name the mechanism, for example an exhausted pool or a refused cache connection.
4. Weigh changes. A deployment close in time gets a limited score, because timing is not proof. A changed setting leads only when it fits the mechanism that the telemetry shows, such as a smaller `DB_POOL_SIZE` and an exhausted pool.
5. When a link is slow but the called service answers normally, attribute the problem to the caller and its link.

This analysis is also a baseline of its own, so the value added by the language model can be measured. See [Evaluation Results](../evaluation-results.md).

## 4. Knowledge retrieval

`services/ai-engine/app/retrieval.py` and `knowledge.py` combine vector search and PostgreSQL full-text search with reciprocal rank fusion, both limited to the pinned revision of the project's sources. The result is reranked by term overlap and service, cut to the relevant lines, and limited to two passages per file.

Retrieval is corrective. Each result set is graded by how many of the wanted terms it covers. A weak one is retried once with operator vocabulary and without the service filter. The same question is never asked twice, and at most four rounds run. Raw telemetry is not embedded.

Each embedding provider, model and dimension has its own collection, so vectors of different models are never mixed.

## 5. Tools

The engine has no database credentials. It calls `POST /internal/v1/sessions/:kind/:id/tools/:tool` with a short-lived token that names one investigation or conversation. The API looks up the project and time window from that session and ignores any the model supplies.

Tools cover logs, traces, service and container metrics, dependencies, detector windows, deployments, code and runbooks, reviewed incidents, and the state of each infrastructure source. All are read-only. There is no tool that runs a shell command, a SQL statement or a URL that the model wrote.

## 6. After the investigation

- A reviewer accepts, changes or rejects the finding. The original output is kept unchanged next to the decision.
- Accepted findings can be saved to incident memory, which later investigations of the same project may cite. Memory is marked as weak evidence: a hypothesis cannot rest on it alone.
- Follow-up questions use the same tools and the same citation rules.
- Reports export as Markdown or JSON, with a timeline and proposed actions. Nothing is executed. Remediation stays with people.
