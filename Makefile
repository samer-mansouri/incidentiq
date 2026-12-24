COMPOSE_PROJECT_NAME ?= incidentiq
COMPOSE := docker compose -p $(COMPOSE_PROJECT_NAME) -f compose.yaml
PYTHON := $(shell if [ -x .venv/bin/python ]; then echo .venv/bin/python; else echo python3; fi)

.PHONY: help bootstrap up up-full down ps logs seed test test-contracts test-migrations check-hygiene demo eval

help:
	@echo "IncidentIQ commands:"
	@echo "  make bootstrap        - Install workspace dependencies (Node via pnpm)"
	@echo "  make up               - Start lightweight local infrastructure (project: $(COMPOSE_PROJECT_NAME))"
	@echo "  make up-full          - Start with optional full observability profile"
	@echo "  make down             - Stop containers (preserves persistent volumes)"
	@echo "  make ps               - Show container status and health"
	@echo "  make logs             - Tail container logs"
	@echo "  make check-hygiene    - Verify no local environment files or keys are staged"
	@echo "  make test-contracts   - Validate JSON Schemas & fixtures across TS and Python"
	@echo "  make test-migrations  - Run SQL migrations and role-isolation verification against Postgres"
	@echo "  make test             - Run available verification checks"
	@echo "  make seed             - Seed demo workspace and simulation fixtures"
	@echo "  make demo             - Run seeded traffic and fault demo"
	@echo "  make eval             - Run evaluation harness"

bootstrap:
	corepack enable >/dev/null 2>&1 || true
	pnpm install --frozen-lockfile=false

up:
	$(COMPOSE) up -d --wait

up-full:
	$(COMPOSE) -f infrastructure/compose/full.yaml up -d --wait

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

test: check-hygiene test-contracts test-migrations

seed:
	@echo "Seed script not implemented yet."

demo:
	@echo "Demo command not implemented yet."

eval:
	@echo "Evaluation harness not implemented yet."
