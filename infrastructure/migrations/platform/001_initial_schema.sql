-- IncidentIQ platform schema (001_initial_schema.sql)
-- Owner: iq_platform

CREATE TABLE IF NOT EXISTS platform.schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Identity & tenancy
CREATE TABLE IF NOT EXISTS platform.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_lower ON platform.users (lower(email));

CREATE TABLE IF NOT EXISTS platform.refresh_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_refresh_sessions_user ON platform.refresh_sessions (user_id);

CREATE TABLE IF NOT EXISTS platform.workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform.memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES platform.workspaces(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'incident_lead', 'engineer')),
  capabilities TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, workspace_id)
);

CREATE TABLE IF NOT EXISTS platform.projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES platform.workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('simulation', 'staging', 'development', 'test')),
  settings_version INT NOT NULL DEFAULT 1,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug)
);

CREATE TABLE IF NOT EXISTS platform.services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  display_name TEXT NOT NULL,
  environment TEXT NOT NULL,
  repository_mapping TEXT,
  dependencies TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, slug, environment),
  UNIQUE (project_id, id)
);

CREATE TABLE IF NOT EXISTS platform.ingestion_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL DEFAULT ARRAY['telemetry:write'],
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_by UUID REFERENCES platform.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ingestion_keys_project ON platform.ingestion_keys (project_id);

-- Telemetry ingestion & storage
CREATE TABLE IF NOT EXISTS platform.ingestion_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'processed', 'partial', 'quarantined', 'failed')),
  accepted_count INT NOT NULL DEFAULT 0,
  rejected_count INT NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'canonical_api',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ingestion_batches_project_time ON platform.ingestion_batches (project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS platform.telemetry_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  batch_id UUID REFERENCES platform.ingestion_batches(id) ON DELETE SET NULL,
  event_id TEXT NOT NULL,
  service_id UUID,
  service_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  service_version TEXT,
  event_time TIMESTAMPTZ NOT NULL,
  observed_time TIMESTAMPTZ NOT NULL DEFAULT now(),
  severity TEXT NOT NULL CHECK (severity IN ('TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL')),
  message TEXT NOT NULL,
  trace_id TEXT,
  span_id TEXT,
  request_id TEXT,
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, event_id),
  FOREIGN KEY (project_id, service_id) REFERENCES platform.services(project_id, id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_telemetry_project_time ON platform.telemetry_events (project_id, event_time DESC, event_id);
CREATE INDEX IF NOT EXISTS idx_telemetry_project_service_time ON platform.telemetry_events (project_id, service_slug, event_time DESC);
CREATE INDEX IF NOT EXISTS idx_telemetry_project_trace_time ON platform.telemetry_events (project_id, trace_id, event_time ASC) WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_telemetry_message_fts ON platform.telemetry_events USING GIN (to_tsvector('english', message));

CREATE TABLE IF NOT EXISTS platform.quarantined_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  batch_id UUID REFERENCES platform.ingestion_batches(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  redacted_payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Detection, alerts & incidents
CREATE TABLE IF NOT EXISTS platform.detector_windows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  metrics JSONB NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('healthy', 'breached', 'insufficient_sample', 'silence')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, rule_id, rule_version, scope_key, window_start)
);

CREATE TABLE IF NOT EXISTS platform.alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  detector_window_id UUID REFERENCES platform.detector_windows(id) ON DELETE SET NULL,
  alert_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  summary TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, alert_key),
  UNIQUE (project_id, id)
);

CREATE TABLE IF NOT EXISTS platform.incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'INVESTIGATING', 'INVESTIGATION_FAILED', 'REVIEW_REQUIRED', 'MITIGATING', 'RESOLVED', 'DISMISSED')),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  origin TEXT NOT NULL CHECK (origin IN ('detector', 'manual')),
  affected_services TEXT[] NOT NULL DEFAULT '{}',
  occurrence_count INT NOT NULL DEFAULT 1,
  version INT NOT NULL DEFAULT 1,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  created_by UUID REFERENCES platform.users(id),
  UNIQUE (project_id, id)
);
-- Prevent concurrent duplicate active incidents for the same project + fingerprint
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_incident_fingerprint
  ON platform.incidents (project_id, fingerprint)
  WHERE state NOT IN ('RESOLVED', 'DISMISSED');
CREATE INDEX IF NOT EXISTS idx_incidents_project_state_seen ON platform.incidents (project_id, state, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS platform.incident_alerts (
  project_id UUID NOT NULL,
  incident_id UUID NOT NULL,
  alert_id UUID NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (incident_id, alert_id),
  FOREIGN KEY (project_id, incident_id) REFERENCES platform.incidents(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, alert_id) REFERENCES platform.alerts(project_id, id) ON DELETE CASCADE
);

-- Knowledge sources & revisions
CREATE TABLE IF NOT EXISTS platform.knowledge_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('runbook', 'code', 'architecture', 'incident_report')),
  uri TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'indexing', 'active', 'failed', 'deactivated')),
  active_revision_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, uri),
  UNIQUE (project_id, id)
);

CREATE TABLE IF NOT EXISTS platform.source_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  source_id UUID NOT NULL,
  revision TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedding_model TEXT,
  embedding_dim INT,
  chunk_count INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('staging', 'indexed', 'active', 'superseded', 'failed')),
  error_message TEXT,
  indexed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_id, revision, content_hash),
  FOREIGN KEY (project_id, source_id) REFERENCES platform.knowledge_sources(project_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS platform.chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  source_id UUID NOT NULL,
  revision_id UUID NOT NULL REFERENCES platform.source_revisions(id) ON DELETE CASCADE,
  service_slug TEXT,
  source_type TEXT NOT NULL,
  path TEXT NOT NULL,
  line_start INT,
  line_end INT,
  symbol TEXT,
  heading TEXT,
  text_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(heading, '') || ' ' || coalesce(symbol, '') || ' ' || text)) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (revision_id, path, line_start, text_hash)
);
CREATE INDEX IF NOT EXISTS idx_chunks_project_revision ON platform.chunks (project_id, revision_id);
CREATE INDEX IF NOT EXISTS idx_chunks_tsv ON platform.chunks USING GIN (tsv);

-- Investigations, evidence, findings & reviews
CREATE TABLE IF NOT EXISTS platform.investigations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  incident_id UUID NOT NULL,
  attempt INT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED')),
  stage TEXT,
  config_hash TEXT NOT NULL,
  input_window JSONB NOT NULL,
  pinned_revisions JSONB NOT NULL DEFAULT '[]'::jsonb,
  model_id TEXT,
  prompt_version TEXT,
  provider_mode TEXT NOT NULL DEFAULT 'fixture' CHECK (provider_mode IN ('fixture', 'openai')),
  langfuse_trace_id TEXT,
  token_usage JSONB,
  latency_ms INT,
  error_message TEXT,
  created_by UUID REFERENCES platform.users(id),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (incident_id, attempt),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, incident_id) REFERENCES platform.incidents(project_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS platform.evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  investigation_id UUID NOT NULL,
  local_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('log_event', 'trace', 'error_group', 'knowledge_chunk', 'deployment', 'detector_window')),
  source_ref TEXT NOT NULL,
  source_revision TEXT,
  excerpt TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (investigation_id, local_id),
  FOREIGN KEY (project_id, investigation_id) REFERENCES platform.investigations(project_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS platform.findings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  investigation_id UUID NOT NULL UNIQUE,
  structured_output JSONB NOT NULL,
  validation_status TEXT NOT NULL CHECK (validation_status IN ('valid', 'qualified', 'insufficient_evidence', 'rejected')),
  validation_issues JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, investigation_id) REFERENCES platform.investigations(project_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS platform.reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  incident_id UUID NOT NULL,
  investigation_id UUID,
  actor_id UUID NOT NULL REFERENCES platform.users(id),
  decision TEXT NOT NULL CHECK (decision IN ('accept', 'modify', 'reject')),
  revised_summary TEXT,
  reason TEXT NOT NULL,
  incident_version INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, incident_id) REFERENCES platform.incidents(project_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_reviews_incident ON platform.reviews (incident_id, created_at DESC);

-- Audit, outbox, dead letters & idempotency
CREATE TABLE IF NOT EXISTS platform.audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID,
  project_id UUID,
  actor_id UUID,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'worker', 'ingestion_key', 'system')),
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_project_time ON platform.audit_events (project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS platform.outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  project_id UUID,
  correlation_id TEXT,
  payload JSONB NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'dispatched', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON platform.outbox (state, next_attempt_at) WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS platform.dead_letters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID,
  queue_name TEXT NOT NULL,
  job_id TEXT NOT NULL,
  correlation_id TEXT,
  payload JSONB NOT NULL,
  failure_reason TEXT NOT NULL,
  attempts INT NOT NULL,
  replay_eligible BOOLEAN NOT NULL DEFAULT true,
  replayed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform.idempotency_keys (
  key TEXT NOT NULL,
  project_id UUID,
  actor_id UUID,
  route TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INT NOT NULL,
  response_body JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (key, route, request_hash)
);

INSERT INTO platform.schema_migrations (version)
VALUES ('001_initial_schema')
ON CONFLICT (version) DO NOTHING;
