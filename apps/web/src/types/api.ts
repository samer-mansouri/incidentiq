export interface ApiError {
  code: string;
  message: string;
  correlation_id: string;
  details?: Record<string, unknown>;
}

export type IncidentState =
  | "OPEN"
  | "INVESTIGATING"
  | "INVESTIGATION_FAILED"
  | "REVIEW_REQUIRED"
  | "MITIGATING"
  | "RESOLVED"
  | "DISMISSED";

export type IncidentSeverity = "low" | "medium" | "high" | "critical";

export type IncidentOrigin = "detector" | "manual";

export interface Incident {
  id: string;
  project_id: string;
  fingerprint: string;
  title: string;
  state: IncidentState;
  severity: IncidentSeverity;
  origin: IncidentOrigin;
  affected_services: string[];
  occurrence_count: number;
  version: number;
  opened_at: string;
  last_seen_at: string;
  resolved_at?: string | null;
}

export interface CreateIncidentRequest {
  title: string;
  severity: IncidentSeverity;
  affected_services: string[];
  /** Groups repeat reports of the same problem. */
  fingerprint: string;
  origin?: IncidentOrigin;
}

export interface TransitionIncidentStateRequest {
  state: IncidentState;
  expected_version: number;
  reason?: string;
}

export type ReviewDecisionType = "accept" | "modify" | "reject";

export interface CreateReviewRequest {
  decision: ReviewDecisionType;
  reason: string;
  revised_summary?: string;
  expected_version: number;
}

export interface ReviewDecisionRecord {
  id?: string;
  incident_id?: string;
  decision: ReviewDecisionType;
  reason: string;
  revised_summary?: string | null;
  reviewer_id?: string;
  created_at?: string;
}

export interface CursorPage<T> {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
}

export type ServiceHealthStatus = "healthy" | "degraded" | "down" | "unknown";

export interface ProjectService {
  id: string;
  project_id: string;
  name?: string;
  display_name?: string;
  slug?: string;
  environment?: string;
  status?: ServiceHealthStatus;
  last_heartbeat_at?: string | null;
  version?: string | null;
  owner_team?: string | null;
  repository_mapping?: string | null;
  dependencies?: string[];
  created_at?: string;
}

export interface Project {
  id: string;
  name: string;
  workspace_id?: string;
  slug?: string;
  environment?: string;
  settings_version?: number;
  role?: string;
  created_at?: string;
}

export interface User {
  id: string;
  email: string;
  name?: string;
  role?: string;
  projects?: Project[];
  memberships?: Array<{ workspace_id: string; role: string; capabilities?: string[] }>;
}

export interface AuthTokens {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface LoginResponse {
  user?: User;
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
}

export interface RefreshResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
}

export type IncidentSort = "last_seen" | "opened" | "occurrences" | "severity";

export interface IncidentListParams {
  /** `active` matches every state except resolved and dismissed. */
  state?: IncidentState | "active" | "";
  from?: string;
  sort?: IncidentSort;
  order?: "asc" | "desc";
  severity?: IncidentSeverity | "";
  service?: string;
  search?: string;
  cursor?: string;
  limit?: number;
}

// Telemetry & Evidence
export type TelemetrySeverity = "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL";

export interface TelemetryEvent {
  id: string;
  project_id: string;
  batch_id: string | null;
  event_id: string;
  service_id: string | null;
  service_slug: string;
  environment: string;
  service_version: string | null;
  event_time: string;
  observed_time: string;
  severity: TelemetrySeverity | string;
  message: string;
  trace_id: string | null;
  span_id: string | null;
  request_id: string | null;
  attributes: Record<string, unknown>;
  created_at: string;
}

export interface LogSearchParams {
  environment?: string;
  service?: string;
  severity?: string;
  from?: string;
  to?: string;
  q?: string;
  trace_id?: string;
  limit?: number;
  cursor?: string;
}

export interface TraceCorrelationResult {
  trace_id: string;
  project_id: string;
  events: TelemetryEvent[];
  services: string[];
}

// Knowledge Sources & Search
export type KnowledgeSourceType = "runbook" | "code" | "architecture" | "incident_report";
export type KnowledgeSourceStatus = "pending" | "indexing" | "active" | "failed" | "deactivated";

export interface KnowledgeSource {
  id: string;
  project_id: string;
  type: KnowledgeSourceType;
  uri: string;
  display_name: string;
  status: KnowledgeSourceStatus;
  active_revision_id: string | null;
  chunk_count?: number | null;
}

export interface CreateKnowledgeSourceRequest {
  type: KnowledgeSourceType;
  uri: string;
  display_name: string;
}

export interface KnowledgeRevision {
  id: string;
  revision: string;
  content_hash: string;
  embedding_model: string | null;
  embedding_dim: number | null;
  chunk_count: number | null;
  status: string;
  error_message: string | null;
  indexed_at: string | null;
  created_at: string;
}

export interface KnowledgeChunk {
  id: string;
  path: string;
  line_start: number | null;
  line_end: number | null;
  symbol: string | null;
  heading: string | null;
  service_slug: string | null;
  text: string;
}

export interface KnowledgeSourceDetail {
  source: KnowledgeSource;
  revisions: KnowledgeRevision[];
  chunks: KnowledgeChunk[];
}

export interface KnowledgeSearchItem {
  id: string;
  project_id: string;
  source_id: string;
  revision_id: string;
  service_slug: string | null;
  source_type: KnowledgeSourceType;
  path: string;
  line_start: number | null;
  line_end: number | null;
  symbol: string | null;
  heading: string | null;
  text_hash: string;
  text: string;
  score: number;
}

export interface KnowledgeSearchResponse {
  items: KnowledgeSearchItem[];
  query: string;
  total: number;
}

export interface KnowledgeSearchParams {
  q: string;
  limit?: number;
  service_slug?: string;
  source_type?: KnowledgeSourceType | "";
}

// Investigations
export type InvestigationRunStatus =
  | "QUEUED"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "REVIEW_REQUIRED"
  | "INSUFFICIENT_EVIDENCE"
  | "PARTIAL";

export type InvestigationResultStatus =
  | "review_required"
  | "insufficient_evidence"
  | "partial"
  | "failed"
  | "cancelled";

export type ConfidenceLevel = "low" | "medium" | "high";

export type EvidenceKind =
  | "log_event"
  | "trace"
  | "error_group"
  | "knowledge_chunk"
  | "deployment"
  | "detector_window";

export interface EvidenceRegistryEntry {
  local_id: string;
  kind: EvidenceKind;
  source_ref: string;
  source_revision?: string | null;
  excerpt: string;
  content_hash: string;
}

export interface InvestigationObservation {
  statement: string;
  evidence_ids: string[];
}

export interface InvestigationHypothesis {
  rank: number;
  cause_category: string;
  affected_service: string;
  summary: string;
  supporting_evidence: string[];
  contradicting_evidence: string[];
  confidence: ConfidenceLevel;
  limitations: string;
  verification_steps: string[];
}

export interface InvestigationRecommendedAction {
  action: string;
  requires_review: true;
}

export interface InvestigationModelInfo {
  id: string;
  prompt_version: string;
  provider_mode?: "fixture" | "openai";
  langfuse_trace_id?: string | null;
}

export interface InvestigationResponsePayload {
  schema_version: 1;
  incident_id: string;
  run_id: string;
  status: InvestigationResultStatus;
  observations: InvestigationObservation[];
  hypotheses: InvestigationHypothesis[];
  recommended_actions: InvestigationRecommendedAction[];
  limitations: string[];
  model: InvestigationModelInfo;
  evidence_registry?: EvidenceRegistryEntry[];
}

export interface InvestigationRun {
  id: string;
  incident_id: string;
  status: InvestigationRunStatus | string;
  current_stage?: string | null;
  error_message?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  created_at?: string;
  attempt?: number;
  model_id?: string | null;
  prompt_version?: string | null;
  provider_mode?: "fixture" | "openai";
  latency_ms?: number | null;
  token_usage?: InvestigationTokenUsage | null;
  input_window?: { start: string; end: string } | null;
  pinned_revisions?: string[];
  findings?: { validation_status?: string; validation_issues?: unknown[] } | null;
  result?: InvestigationResponsePayload | null;
}

export interface InvestigationTokenUsage {
  source?: string;
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  estimated_cost_usd?: number | null;
  model_calls?: number | null;
}

export interface IncidentReport {
  generated_at: string;
  timeline: Array<{
    timestamp: string;
    event_type: string;
    summary: string;
    metadata?: Record<string, unknown>;
  }>;
}

export interface FollowUpQuestionResponse {
  answer: string;
  grounded?: boolean;
  citations?: string[];
  evidence_ids?: string[];
  limitations?: string[];
  insufficient_evidence?: boolean;
}

// Simulator
export type DemoRunState =
  | "CREATED"
  | "RUNNING"
  | "FAULT_ACTIVE"
  | "RECOVERING"
  | "FINISHED"
  | "FAILED";

export type ScenarioId = "S00" | "S01" | "S02" | "S03" | "S04" | "S05" | "S09" | "S10";

export interface WorkloadConfig {
  target_rps: number;
  duration_seconds: number;
  warmup_seconds: number;
  mix: { browse: number; auth: number; checkout: number; order_lookup: number };
}

export interface DemoRun {
  id: string;
  demo_project_id: string;
  seed: number;
  workload_config: Partial<WorkloadConfig>;
  state: DemoRunState;
  started_at: string;
  finished_at?: string | null;
}

export interface CreateDemoRunRequest {
  seed: number;
  workload_config: WorkloadConfig;
}

export interface InjectFaultRequest {
  scenario_id: ScenarioId;
  service: string;
  duration_seconds: number;
  parameters?: Record<string, string | number | boolean>;
}

export interface FaultInjectionResponse {
  fault_id: string;
  run_id: string;
  active: boolean;
  expires_at: string | null;
  duration_seconds: number;
}

export interface ClearFaultResponse {
  fault_id: string;
  run_id: string;
  active: boolean;
  cleared_at: string | null;
}

// Evaluations
export interface EvaluationRun {
  id: string;
  dataset_version: string;
  config_hash: string;
  provider_mode: "fixture" | "openai";
  config: Record<string, unknown>;
  started_at: string;
  finished_at?: string | null;
}

export interface EvaluationScenarioOutcome {
  scenario_id: string;
  seed: number;
  expected_incident: boolean;
  detected_incident: boolean;
  outcome: string;
  notes?: string;
}

export interface EvaluationResult {
  run_id: string;
  dataset_version: string;
  provider_mode: "fixture" | "openai";
  is_fixture_plumbing_only: boolean;
  metrics: Record<string, number | null>;
  denominators?: Record<string, number>;
  scenario_outcomes: EvaluationScenarioOutcome[];
}

export interface RetrievalComparison {
  k: number;
  query_count: number;
  vector_recall_at_k: number | null;
  hybrid_recall_at_k: number | null;
  vector_mrr: number | null;
  hybrid_mrr: number | null;
}

export interface EvaluationSummaryItem {
  artifact?: string;
  run: EvaluationRun;
  result?: EvaluationResult | null;
  retrieval_comparison?: RetrievalComparison | null;
  cost_status?: string | null;
  generation_model?: string | null;
  embedding_model?: string | null;
  application_version?: string | null;
}

// Project insights
export type InsightRange = "1h" | "6h" | "24h" | "7d";

export interface RequestTotals {
  requests: number;
  errors_5xx: number;
  p95_ms: number | null;
}

export interface ServiceInsight extends RequestTotals {
  slug: string;
  last_event_at: string | null;
  detector_result: "breached" | "healthy" | null;
  detector_at: string | null;
}

export interface InvestigationUsage {
  provider_mode: string;
  model_id: string | null;
  runs: number;
  succeeded: number;
  failed: number;
  runs_with_usage: number;
  total_tokens: number | null;
  estimated_cost_usd: number | null;
  avg_latency_ms: number | null;
}

export interface ProjectInsights {
  range: InsightRange;
  from: string;
  to: string;
  bucket_seconds: number;
  totals: RequestTotals & { events: number; warn_events: number; error_events: number };
  previous: RequestTotals;
  series: Array<RequestTotals & { t: string }>;
  services: ServiceInsight[];
  incidents: {
    by_state: Partial<Record<IncidentState, number>>;
    active_by_severity: Partial<Record<IncidentSeverity, number>>;
    opened_in_range: number;
  };
  detection: {
    windows: number;
    breached: number;
    healthy: number;
    insufficient_sample: number;
    series: Array<{ t: string; breached: number; healthy: number }>;
  };
  investigations: InvestigationUsage[];
}

// Administration
export interface IngestionKey {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  /** Present only in the response that creates the key. */
  key?: string;
}

export interface AuditEvent {
  id: string;
  actor_type?: string;
  actor_id?: string | null;
  action: string;
  resource_type?: string | null;
  resource_id?: string | null;
  created_at: string;
}
