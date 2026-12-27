# Case Study: Diagnosing Incidents from Evidence

## Problem

When one service fails, its callers fail too, and the loudest alert often names the wrong service. The question was whether software can find the origin from logs, traces, metrics and infrastructure events, show the evidence for it, and say "I don't know" when the evidence is not there. A second question was what a language model adds to that, compared with plain rules.

## What was built

IncidentIQ collects telemetry from an application, opens incidents with fixed detection rules, and investigates each one. The investigation reads evidence through 31 bounded, read-only tools, follows failing calls to the deepest service that explains them, compares several causes, and checks every cited piece of evidence. A person accepts or rejects the result. The system never changes a running service.

Six parts work together: a Next.js console, a NestJS API, a BullMQ worker, a Flask and LangGraph investigation engine, an OpenTelemetry receiver and a collector for infrastructure events. PostgreSQL, Redis and Qdrant store the data.

## Decisions

- **The engine has no database access.** It asks the API through short-lived tokens, so tenant limits are enforced in one place, and an injected instruction in a log line has nothing to reach.
- **Causal analysis runs without a model.** It is fast, repeatable and free. The model gets its result as one input that can be wrong.
- **Detection never uses a model.** An alert must not depend on a paid external service.
- **A cause needs evidence.** Citations that do not exist are removed, and a hypothesis that fails its checks is rejected with the reason shown.

## Measuring it

Seven strategies investigated the same incidents, from fixed rules to an agent with memory. Each scenario broke a real running service: a stopped container, a table lock, a slow query, a defective release. The code and the 84 test cases were frozen before the final run.

Detection found 63 of 68 failures without a false alert in 16 healthy cases. Fixed rules named the right cause and service first in 11 of 68 cases, a language model with basic telemetry in 34, and the causal analysis in 59.

The answer to the second question was sobering. Given the causal analysis, the model and the tool-using agent were right in exactly the same 59 cases, at 9 to 20 seconds each instead of a fraction of a second. The value came from modelling how services depend on each other. The model adds a readable explanation and answers to questions. What memory of earlier incidents adds was not measured, because the model almost never looked it up. The [full results](evaluation-results.md) include the failures.

## What went wrong on the way

- Paused containers looked healthy, because queued calls succeeded once the container resumed. The collector did not report pauses.
- A caller that gives up after a few milliseconds looks like a broken network. Comparing how many calls arrived separated the two.
- The test shop ran out of stock during long test runs, which looked like an outage. Stock is now reset before every case.
- An Ansible failure from hours earlier was blamed for a new incident. Events now expire as causes 30 minutes before the incident starts.
- The API ignored the stop signal and was killed while requests were running.

Each of these has a regression test or a repeatable demonstration, except the last one, which was checked by stopping the running container.

## Limits

All measurements come from one computer running a simulated shop. They say nothing about production traffic, other architectures or the time an engineer would save, which was not measured.
