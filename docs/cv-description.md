# Project Description for a CV

Every number below comes from the [evaluation](evaluation-results.md) of 84 frozen cases in a simulated shop on one computer.

## One line

Built IncidentIQ, a platform that detects failures in a microservice system and traces them to their cause with cited evidence.

## Short version

- Designed an incident investigation platform with Next.js, NestJS, Flask, LangGraph, PostgreSQL, Redis and Qdrant, fed by OpenTelemetry and by events from Docker, Kubernetes, Helm, Argo CD, Terraform and Ansible.
- Wrote a causal analysis that follows failing calls between services. It named the correct cause first in 59 of 68 real failures (87%), against 11 (16%) for fixed rules and 34 (50%) for a language model with basic telemetry.
- Built an evaluation of seven strategies on 84 frozen cases. It showed that the language model named no more causes than the causal analysis, which needs no model and answers in under a second.
- Limited the investigation agent to 31 read-only tools with budgets, tenant isolation, checked citations and human approval.

## What not to claim

The project has no customers and has not run in production. Time or money saved was not measured.
