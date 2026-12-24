-- IncidentIQ benchmark schema (001_initial_schema.sql)
-- Owner: iq_bench (strictly isolated from iq_platform, iq_sim, and services/ai-engine)

CREATE TABLE IF NOT EXISTS benchmark.schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS benchmark.scenario_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  demo_project_id UUID NOT NULL,
  seed INT NOT NULL,
  workload_config JSONB NOT NULL,
  measured_summary JSONB,
  state TEXT NOT NULL CHECK (state IN ('CREATED', 'RUNNING', 'FAULT_ACTIVE', 'RECOVERING', 'FINISHED', 'FAILED')),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS benchmark.benchmark_labels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES benchmark.scenario_runs(id) ON DELETE CASCADE,
  scenario_id TEXT NOT NULL,
  expected_incident BOOLEAN NOT NULL,
  expected_cause_category TEXT,
  expected_origin_service TEXT,
  fault_params JSONB NOT NULL DEFAULT '{}'::jsonb,
  fault_started_at TIMESTAMPTZ,
  fault_cleared_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_benchmark_labels_run ON benchmark.benchmark_labels (run_id);

CREATE TABLE IF NOT EXISTS benchmark.evaluation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_version TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  provider_mode TEXT NOT NULL CHECK (provider_mode IN ('fixture', 'openai')),
  config JSONB NOT NULL,
  results JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

INSERT INTO benchmark.schema_migrations (version)
VALUES ('001_initial_schema')
ON CONFLICT (version) DO NOTHING;
