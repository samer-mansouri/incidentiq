COMPOSE_PROJECT_NAME ?= incidentiq
COMPOSE := docker compose -p $(COMPOSE_PROJECT_NAME) -f compose.yaml
PYTHON := $(shell if [ -x .venv/bin/python ]; then echo .venv/bin/python; else echo python3; fi)

.PHONY: help bootstrap up up-full down ps logs migrate seed demo demo-dependency demo-release demo-external demo-automation demo-database demo-kubernetes demo-recorded eval traffic test-e2e test-perf test-contracts test-migrations check-hygiene verify-setup test

help:
	@echo "IncidentIQ commands:"
	@echo "  make bootstrap        - Install workspace dependencies (Node via pnpm)"
	@echo "  make verify-setup     - Verify clean-clone prerequisites, env template, and compose config"
	@echo "  make up               - Start lightweight local infrastructure (project: $(COMPOSE_PROJECT_NAME))"
	@echo "  make up-full          - Start with metrics, logs, traces and collectors"
	@echo "  make down             - Stop containers (preserves persistent volumes)"
	@echo "  make ps               - Show container status and health"
	@echo "  make logs             - Tail container logs"
	@echo "  make migrate          - Create or update the database schemas; safe to repeat"
	@echo "  make seed             - Idempotently seed simulation and platform demo fixtures"
	@echo "  make demo             - Run seeded traffic and S01 fault/recovery demo"
	@echo "  make demo-dependency  - Full incident: payment outage, investigation, review, recovery (also demo-release, demo-external, demo-automation, demo-database, demo-kubernetes)"
	@echo "  make demo-recorded    - Load the results of real demonstrations into a read-only project, no lab needed"
	@echo "  make traffic          - Send bounded simulator traffic (RPS, DURATION, SEED)"
	@echo "  make eval             - Run fixture-mode evaluation harness (dev dataset)"
	@echo "  make test-e2e         - Run automated fixture-mode end-to-end suite"
	@echo "  make test-perf        - Run bounded performance and resource benchmark"
	@echo "  make check-hygiene    - Verify no local environment files or keys are staged"
	@echo "  make test-contracts   - Validate JSON Schemas & fixtures across TS and Python"
	@echo "  make test-migrations  - Run SQL migrations and role-isolation verification against Postgres"
	@echo "  make test             - Run available verification checks"

bootstrap:
	corepack enable >/dev/null 2>&1 || true
	pnpm install --frozen-lockfile=false

verify-setup:
	@command -v node >/dev/null 2>&1 || (echo "ERROR: node is required" && exit 1)
	@command -v pnpm >/dev/null 2>&1 || (echo "ERROR: pnpm is required" && exit 1)
	@command -v $(PYTHON) >/dev/null 2>&1 || (echo "ERROR: python3 is required" && exit 1)
	@command -v docker >/dev/null 2>&1 || (echo "ERROR: docker is required" && exit 1)
	@test -f .env.example || (echo "ERROR: .env.example missing" && exit 1)
	@$(COMPOSE) config --quiet
	@$(MAKE) check-hygiene
	@echo "OK: Clean-clone setup verification passed."

up:
	$(COMPOSE) up -d --wait

up-full:
	@test -f infrastructure/observability/generated/cadvisor.json || (echo "ERROR: run infrastructure/observability/configure.sh <project-id> first" && exit 1)
	$(COMPOSE) -f infrastructure/compose/observability.yaml --profile observability up -d

down:
	$(COMPOSE) down

ps:
	$(COMPOSE) ps

logs:
	$(COMPOSE) logs -f --tail=100

check-hygiene:
	bash infrastructure/scripts/check-hygiene.sh

test-contracts:
	pnpm --filter @incidentiq/contracts validate:ts
	$(PYTHON) packages/contracts/python/validate_contracts.py

test-migrations:
	bash infrastructure/migrations/verify_migrations.sh

migrate:
	bash infrastructure/migrations/verify_migrations.sh

seed:
	$(PYTHON) tests/e2e/seed.py

demo: seed
	$(PYTHON) tests/e2e/run_e2e.py --demo-only

demo-dependency demo-release demo-external demo-automation demo-database demo-kubernetes: seed
	$(PYTHON) tests/e2e/demos.py $(@:demo-%=%)

demo-recorded: seed
	$(PYTHON) tests/e2e/recorded_demos.py load

RPS ?= 10
DURATION ?= 120
SEED ?= 42

traffic:
	docker build -q -t incidentiq-traffic -f simulation/traffic/Dockerfile . >/dev/null
	docker run --rm --network incidentiq_net -e TARGET_RPS=$(RPS) -e DURATION_SECONDS=$(DURATION) -e SEED=$(SEED) incidentiq-traffic

eval:
	AI_PROVIDER=fixture $(PYTHON) -m evaluations.runner \
		--dataset dev \
		--provider-mode fixture \
		--output evaluations/results/fixture-plumbing-dev.json

test-e2e: seed
	AI_PROVIDER=fixture $(PYTHON) tests/e2e/run_e2e.py

test-perf: seed
	AI_PROVIDER=fixture $(PYTHON) tests/performance/benchmark.py

test: check-hygiene test-contracts test-migrations
