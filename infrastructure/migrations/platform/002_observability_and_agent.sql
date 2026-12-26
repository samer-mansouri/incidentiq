-- IncidentIQ platform schema (002_observability_and_agent.sql)
-- Owner: iq_platform. Additive: existing rows and columns are preserved.
-- Every table carries project_id; children reference (project_id, parent) so a row
-- can never point at another tenant's parent.

-- Distributed trace spans with real parent links
CREATE TABLE IF NOT EXISTS platform.trace_spans (
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  service_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  service_version TEXT,
  operation TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'internal' CHECK (kind IN ('internal', 'server', 'client', 'producer', 'consumer')),
  start_time TIMESTAMPTZ NOT NULL,
  duration_ms DOUBLE PRECISION NOT NULL CHECK (duration_ms >= 0),
  status TEXT NOT NULL DEFAULT 'unset' CHECK (status IN ('unset', 'ok', 'error')),
  http_status INT,
  peer_service TEXT,
  peer_kind TEXT CHECK (peer_kind IN ('service', 'database', 'cache', 'queue', 'external')),
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, trace_id, span_id)
);
CREATE INDEX IF NOT EXISTS idx_spans_project_time ON platform.trace_spans (project_id, start_time DESC);
CREATE INDEX IF NOT EXISTS idx_spans_project_service_time ON platform.trace_spans (project_id, service_slug, start_time DESC);

-- Registered telemetry and infrastructure event sources
CREATE TABLE IF NOT EXISTS platform.event_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN (
    'docker', 'kubernetes', 'terraform', 'ansible', 'helm', 'argocd', 'nginx',
    'postgresql', 'redis', 'linux', 'prometheus', 'deployment', 'configuration')),
  source_instance TEXT NOT NULL,
  environment TEXT NOT NULL,
  cluster TEXT,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  previous_key_hash TEXT UNIQUE,
  previous_key_expires_at TIMESTAMPTZ,
  health JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_event_at TIMESTAMPTZ,
  last_heartbeat_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_by UUID REFERENCES platform.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, name),
  UNIQUE (project_id, id)
);

-- Normalized infrastructure events (contract: infra-event.schema.json)
CREATE TABLE IF NOT EXISTS platform.infra_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  source_id UUID NOT NULL,
  event_key TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_instance TEXT NOT NULL,
  environment TEXT NOT NULL,
  cluster TEXT,
  namespace TEXT,
  service_slug TEXT,
  resource_kind TEXT,
  resource_name TEXT,
  workload TEXT,
  container TEXT,
  host TEXT,
  event_time TIMESTAMPTZ NOT NULL,
  observed_time TIMESTAMPTZ NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  category TEXT NOT NULL CHECK (category IN (
    'lifecycle', 'health', 'resource', 'scheduling', 'deployment', 'configuration',
    'connectivity', 'access', 'provisioning', 'automation', 'alert')),
  operation TEXT NOT NULL,
  execution_id TEXT,
  correlation_id TEXT,
  trace_id TEXT,
  span_id TEXT,
  revision TEXT,
  previous_revision TEXT,
  message TEXT NOT NULL,
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurrences INT NOT NULL DEFAULT 1,
  last_seen_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, source_id, event_key),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, source_id) REFERENCES platform.event_sources(project_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_infra_events_project_time ON platform.infra_events (project_id, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_infra_events_project_service_time ON platform.infra_events (project_id, service_slug, last_seen_at DESC);

-- Deployment and configuration history
CREATE TABLE IF NOT EXISTS platform.deployments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  external_key TEXT NOT NULL,
  service_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('deploy', 'rollback', 'config')),
  revision TEXT NOT NULL,
  previous_revision TEXT,
  commit_sha TEXT,
  image_digest TEXT,
  status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed')),
  change_summary TEXT NOT NULL DEFAULT '',
  config_changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  source TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, external_key),
  UNIQUE (project_id, id)
);
CREATE INDEX IF NOT EXISTS idx_deployments_project_time ON platform.deployments (project_id, started_at DESC);

-- Investigation execution records: stages, tool calls and model calls
CREATE TABLE IF NOT EXISTS platform.investigation_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  investigation_id UUID NOT NULL,
  seq INT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('stage', 'tool', 'model', 'retrieval', 'decision')),
  stage TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'empty', 'error', 'rejected', 'skipped')),
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary TEXT NOT NULL DEFAULT '',
  evidence_ids TEXT[] NOT NULL DEFAULT '{}',
  duration_ms INT NOT NULL DEFAULT 0,
  input_tokens INT,
  output_tokens INT,
  cost_usd NUMERIC(12, 8),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (investigation_id, seq),
  FOREIGN KEY (project_id, investigation_id) REFERENCES platform.investigations(project_id, id) ON DELETE CASCADE
);

ALTER TABLE platform.investigations ADD COLUMN IF NOT EXISTS strategy TEXT NOT NULL DEFAULT 'agent'
  CHECK (strategy IN ('rules', 'causal', 'llm_basic', 'llm_rag', 'llm_causal', 'agent', 'agent_memory'));

ALTER TABLE platform.evidence DROP CONSTRAINT IF EXISTS evidence_kind_check;
ALTER TABLE platform.evidence ADD CONSTRAINT evidence_kind_check CHECK (kind IN (
  'log_event', 'trace', 'error_group', 'knowledge_chunk', 'deployment', 'detector_window',
  'metric_series', 'infra_event', 'config_change', 'service_dependency', 'causal_analysis', 'similar_incident'));

ALTER TABLE platform.knowledge_sources DROP CONSTRAINT IF EXISTS knowledge_sources_type_check;
ALTER TABLE platform.knowledge_sources ADD CONSTRAINT knowledge_sources_type_check CHECK (type IN (
  'runbook', 'code', 'architecture', 'incident_report', 'configuration', 'documentation'));

-- Incident memory: only human decisions move an entry to 'validated'
CREATE TABLE IF NOT EXISTS platform.incident_memory (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  incident_id UUID NOT NULL,
  investigation_id UUID,
  revision INT NOT NULL DEFAULT 1,
  trust TEXT NOT NULL DEFAULT 'unverified' CHECK (trust IN ('validated', 'unverified', 'rejected', 'superseded')),
  cause_category TEXT NOT NULL,
  origin_service TEXT NOT NULL,
  affected_services TEXT[] NOT NULL DEFAULT '{}',
  signals TEXT[] NOT NULL DEFAULT '{}',
  summary TEXT NOT NULL,
  resolution TEXT,
  reviewed_by UUID REFERENCES platform.users(id),
  reviewed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', summary || ' ' || coalesce(resolution, ''))) STORED,
  UNIQUE (incident_id, revision),
  FOREIGN KEY (project_id, incident_id) REFERENCES platform.incidents(project_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_incident_memory_lookup ON platform.incident_memory (project_id, trust, occurred_at DESC);

-- Service-level objectives
CREATE TABLE IF NOT EXISTS platform.slos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  service_slug TEXT NOT NULL,
  name TEXT NOT NULL,
  indicator TEXT NOT NULL CHECK (indicator IN ('availability', 'latency')),
  objective NUMERIC(6, 5) NOT NULL CHECK (objective > 0 AND objective < 1),
  latency_threshold_ms INT CHECK (latency_threshold_ms > 0),
  window_hours INT NOT NULL DEFAULT 168 CHECK (window_hours BETWEEN 1 AND 720),
  created_by UUID REFERENCES platform.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, name),
  CHECK (indicator <> 'latency' OR latency_threshold_ms IS NOT NULL)
);

-- Outbound notifications (destinations are allowlisted by the API)
CREATE TABLE IF NOT EXISTS platform.notification_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES platform.projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  min_severity TEXT NOT NULL DEFAULT 'high' CHECK (min_severity IN ('low', 'medium', 'high', 'critical')),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES platform.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, name),
  UNIQUE (project_id, id)
);
CREATE TABLE IF NOT EXISTS platform.notification_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  channel_id UUID NOT NULL,
  incident_id UUID NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('incident.opened', 'incident.recovery_observed', 'investigation.completed')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  response_code INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  UNIQUE (channel_id, incident_id, event),
  FOREIGN KEY (project_id, channel_id) REFERENCES platform.notification_channels(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, incident_id) REFERENCES platform.incidents(project_id, id) ON DELETE CASCADE
);

-- Follow-up questions about an incident
CREATE TABLE IF NOT EXISTS platform.conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  incident_id UUID NOT NULL,
  input_window JSONB NOT NULL,
  created_by UUID NOT NULL REFERENCES platform.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, id),
  FOREIGN KEY (project_id, incident_id) REFERENCES platform.incidents(project_id, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS platform.conversation_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  conversation_id UUID NOT NULL,
  seq INT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL CHECK (length(content) <= 8000),
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
  token_usage JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, seq),
  FOREIGN KEY (project_id, conversation_id) REFERENCES platform.conversations(project_id, id) ON DELETE CASCADE
);

-- Postmortem drafts; every save is a new version
CREATE TABLE IF NOT EXISTS platform.postmortems (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  incident_id UUID NOT NULL,
  version INT NOT NULL,
  body JSONB NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('generated', 'edited')),
  created_by UUID NOT NULL REFERENCES platform.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (incident_id, version),
  FOREIGN KEY (project_id, incident_id) REFERENCES platform.incidents(project_id, id) ON DELETE CASCADE
);

INSERT INTO platform.schema_migrations (version)
VALUES ('002_observability_and_agent')
ON CONFLICT (version) DO NOTHING;
