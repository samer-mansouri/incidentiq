export type SeverityLevel = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
export type IncidentSeverity = 'low' | 'medium' | 'high' | 'critical';
export type WindowResult = 'healthy' | 'breached' | 'insufficient_sample' | 'silence';
export type IncidentState =
  | 'OPEN'
  | 'INVESTIGATING'
  | 'INVESTIGATION_FAILED'
  | 'REVIEW_REQUIRED'
  | 'MITIGATING'
  | 'RESOLVED'
  | 'DISMISSED';

export interface TelemetryEventRecord {
  id?: string;
  project_id: string;
  event_id: string;
  service_slug: string;
  environment: string;
  event_time: string;
  observed_time?: string;
  severity: SeverityLevel;
  message: string;
  trace_id?: string | null;
  span_id?: string | null;
  request_id?: string | null;
  attributes: Record<string, string | number | boolean | null>;
}

export interface DetectorWindowMetrics {
  request_count: number;
  error_count: number;
  error_ratio: number | null;
  p95_latency_ms: number | null;
  dependency_failures?: number;
}

export interface DetectorWindowRecord {
  id?: string;
  project_id: string;
  rule_id: string;
  rule_version: string;
  scope_key: string;
  window_start: string;
  window_end: string;
  metrics: DetectorWindowMetrics;
  result: WindowResult;
  created_at?: string;
}

export interface AlertRecord {
  id: string;
  project_id: string;
  detector_window_id: string | null;
  alert_key: string;
  fingerprint: string;
  severity: IncidentSeverity;
  summary: string;
  evidence: Record<string, unknown>;
  created_at: string;
}

export interface IncidentRecord {
  id: string;
  project_id: string;
  fingerprint: string;
  title: string;
  state: IncidentState;
  severity: IncidentSeverity;
  origin: 'detector' | 'manual';
  affected_services: string[];
  occurrence_count: number;
  version: number;
  opened_at: string;
  last_seen_at: string;
  resolved_at: string | null;
}

export interface InvestigationRecord {
  id: string;
  project_id: string;
  incident_id: string;
  attempt: number;
  state: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'CANCELLED';
  config_hash: string;
  input_window: { start: string; end: string };
  pinned_revisions: string[];
  model_id?: string | null;
  prompt_version?: string | null;
  provider_mode: 'fixture' | 'openai';
  langfuse_trace_id?: string | null;
  latency_ms?: number | null;
  error_message?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
}

export interface InvestigationExecuteJobPayload {
  investigation_id: string;
  incident_id: string;
  project_id: string;
  correlation_id: string;
  attempt: number;
  input_window: { start: string; end: string };
  pinned_revisions: string[];
  provider_mode?: 'fixture' | 'openai';
  model_id?: string | null;
}

export interface EvidenceRegistryEntry {
  local_id: string;
  kind: string;
  source_ref: string;
  source_revision?: string | null;
  excerpt: string;
  content_hash: string;
}

export interface InvestigationResponse {
  schema_version: 1;
  incident_id: string;
  run_id: string;
  status: 'review_required' | 'insufficient_evidence' | 'partial' | 'failed' | 'cancelled';
  observations: Array<{ statement: string; evidence_ids: string[] }>;
  hypotheses: Array<{
    rank: number;
    cause_category: string;
    affected_service: string;
    summary: string;
    supporting_evidence: string[];
    contradicting_evidence: string[];
    confidence: 'low' | 'medium' | 'high';
    limitations: string;
    verification_steps: string[];
  }>;
  recommended_actions: Array<{ action: string; requires_review: true }>;
  limitations: string[];
  execution?: { strategy: string; embedding_tokens?: number; estimated_cost_usd?: number | null };
  model: {
    id: string;
    prompt_version: string;
    provider_mode?: 'fixture' | 'openai';
    langfuse_trace_id?: string | null;
  };
  evidence_registry?: EvidenceRegistryEntry[];
}

export interface QueryResultLike<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface DetectionDbClient {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<QueryResultLike<T>>;
}

export interface DetectionDb extends DetectionDbClient {
  withTransaction<T>(fn: (client: DetectionDbClient) => Promise<T>): Promise<T>;
}

export interface DetectionEvaluationOutcome {
  windowsPersisted: number;
  alertsCreated: number;
  incidentsOpened: number;
  incidentsUpdated: number;
  investigationsQueued: number;
  recoveryObservationsRecorded: number;
}
