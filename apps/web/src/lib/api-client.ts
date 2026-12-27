import type {
  ApiError,
  AuthTokens,
  ClearFaultResponse,
  ConversationMessage,
  ConversationSendResponse,
  CreatedEventSourceKey,
  CreateDemoRunRequest,
  CreateEventSourceRequest,
  CreateIncidentRequest,
  CreateKnowledgeSourceRequest,
  CreateNotificationChannelRequest,
  CreateReviewRequest,
  CreateSloRequest,
  CursorPage,
  DemoRun,
  DeploymentFilters,
  DeploymentRecord,
  EvaluationComparison,
  EvaluationSummaryItem,
  EventSource,
  FaultInjectionResponse,
  FollowUpQuestionResponse,
  Incident,
  IncidentConversation,
  IncidentListParams,
  IncidentMemoryRecord,
  InjectFaultRequest,
  InfraEvent,
  InfraEventDetail,
  InfraEventFilters,
  IncidentInfraEvents,
  InvestigationRun,
  InvestigationStep,
  KnowledgeSearchParams,
  KnowledgeSearchResponse,
  KnowledgeSource,
  LoginRequest,
  LoginResponse,
  LogSearchParams,
  MemoryTrust,
  MetricName,
  MetricResult,
  NotificationChannelRecord,
  NotificationDeliveryRecord,
  PostmortemBody,
  PostmortemRecord,
  Project,
  ProjectService,
  RecordMemoryRequest,
  RefreshResponse,
  ReliabilityRange,
  ReliabilitySummary,
  ReviewDecisionRecord,
  RotatedEventSourceKey,
  SloRecord,
  SloReportItem,
  TelemetryEvent,
  TimeRange,
  Topology,
  TraceCorrelationResult,
  TraceSearchParams,
  TraceSpansResponse,
  TraceSummary,
  TransitionIncidentStateRequest,
  UpdateNotificationChannelRequest,
  User,
  AuditEvent,
  IncidentReport,
  IngestionKey,
  InsightRange,
  KnowledgeSourceDetail,
  ProjectInsights,
} from "@/types/api";

export const DEFAULT_API_URL = "http://127.0.0.1:4000/api/v1";

const STORAGE_KEY = "incidentiq_auth_tokens";

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  const base = configured && configured.length > 0 ? configured : DEFAULT_API_URL;
  return base.replace(/\/+$/, "");
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly correlationId: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, error: ApiError) {
    super(error.message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = error.code;
    this.correlationId = error.correlation_id;
    this.details = error.details;
  }
}

let inMemoryTokens: AuthTokens | null = null;

export function getStoredTokens(): AuthTokens | null {
  if (inMemoryTokens) {
    return inMemoryTokens;
  }
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthTokens;
    if (parsed && typeof parsed.access_token === "string") {
      inMemoryTokens = parsed;
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function setStoredTokens(tokens: AuthTokens | null): void {
  inMemoryTokens = tokens;
  if (typeof window === "undefined") {
    return;
  }
  try {
    if (tokens) {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(tokens));
    } else {
      window.sessionStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted environments
  }
}

export function clearStoredTokens(): void {
  setStoredTokens(null);
}

function isApiErrorPayload(value: unknown): value is ApiError {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === "string" &&
    candidate.code.length > 0 &&
    typeof candidate.message === "string" &&
    candidate.message.length > 0 &&
    typeof candidate.correlation_id === "string" &&
    candidate.correlation_id.length > 0
  );
}

function normalizeCollection<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) {
    return payload as T[];
  }
  if (payload && typeof payload === "object" && Array.isArray((payload as { items?: unknown }).items)) {
    return (payload as { items: T[] }).items;
  }
  return [];
}

function normalizeCursorPage<T>(payload: unknown): CursorPage<T> {
  if (Array.isArray(payload)) {
    return {
      items: payload as T[],
      next_cursor: null,
      has_more: false,
    };
  }
  if (payload && typeof payload === "object") {
    const candidate = payload as Partial<CursorPage<T>>;
    return {
      items: Array.isArray(candidate.items) ? candidate.items : [],
      next_cursor: typeof candidate.next_cursor === "string" ? candidate.next_cursor : null,
      has_more: Boolean(candidate.has_more),
    };
  }
  return { items: [], next_cursor: null, has_more: false };
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  onUnauthorized?: () => void;
}

export class ApiClient {
  private readonly baseUrlOverride?: string;
  private readonly fetchImpl?: typeof fetch;
  private onUnauthorizedHandler?: () => void;
  private refreshPromise: Promise<boolean> | null = null;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrlOverride = options.baseUrl?.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl;
    this.onUnauthorizedHandler = options.onUnauthorized;
  }

  setOnUnauthorized(handler: (() => void) | undefined): void {
    this.onUnauthorizedHandler = handler;
  }

  private getBaseUrl(): string {
    return this.baseUrlOverride ?? getApiBaseUrl();
  }

  private getFetch(): typeof fetch {
    return this.fetchImpl ?? fetch;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    options: { skipAuthRefresh?: boolean; rawText?: boolean } = {}
  ): Promise<T> {
    const url = `${this.getBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", options.rawText ? "text/markdown, text/plain, application/json" : "application/json");
    }
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const tokens = getStoredTokens();
    if (tokens?.access_token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${tokens.access_token}`);
    }

    let response: Response;
    try {
      response = await this.getFetch()(url, {
        ...init,
        headers,
        credentials: init.credentials ?? "include",
      });
    } catch (err) {
      throw new ApiClientError(0, {
        code: "NETWORK_ERROR",
        message: err instanceof Error ? err.message : "Unable to reach the API server.",
        correlation_id: "client-network-error",
      });
    }

    if (response.status === 401 && !options.skipAuthRefresh) {
      const refreshed = await this.tryRefresh();
      if (refreshed) {
        return this.request<T>(path, init, { ...options, skipAuthRefresh: true });
      }
      clearStoredTokens();
      this.onUnauthorizedHandler?.();
    }

    if (!response.ok) {
      const errorPayload = await this.parseErrorResponse(response);
      throw new ApiClientError(response.status, errorPayload);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    if (options.rawText) {
      return text as unknown as T;
    }
    if (!text) {
      return undefined as T;
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiClientError(response.status, {
        code: "INVALID_RESPONSE",
        message: "Received an invalid JSON response from the API.",
        correlation_id: response.headers.get("x-correlation-id") ?? "unknown",
      });
    }
  }

  private async parseErrorResponse(response: Response): Promise<ApiError> {
    const fallbackCorrelationId = response.headers.get("x-correlation-id") ?? "unknown";
    try {
      const payload = (await response.json()) as unknown;
      if (isApiErrorPayload(payload)) {
        return payload;
      }
      if (payload && typeof payload === "object") {
        const record = payload as Record<string, unknown>;
        return {
          code: typeof record.code === "string" ? record.code : `HTTP_${response.status}`,
          message:
            typeof record.message === "string"
              ? record.message
              : response.statusText || `Request failed with status ${response.status}`,
          correlation_id:
            typeof record.correlation_id === "string" ? record.correlation_id : fallbackCorrelationId,
          details:
            record.details && typeof record.details === "object"
              ? (record.details as Record<string, unknown>)
              : undefined,
        };
      }
    } catch {
      // Ignore JSON parse failure on error responses
    }

    return {
      code: `HTTP_${response.status}`,
      message: response.statusText || `Request failed with status ${response.status}`,
      correlation_id: fallbackCorrelationId,
    };
  }

  private async tryRefresh(): Promise<boolean> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }
    this.refreshPromise = (async () => {
      try {
        await this.refresh();
        return true;
      } catch {
        return false;
      } finally {
        this.refreshPromise = null;
      }
    })();
    return this.refreshPromise;
  }

  async login(payload: LoginRequest): Promise<LoginResponse> {
    const data = await this.request<LoginResponse>(
      "/auth/login",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      { skipAuthRefresh: true }
    );
    if (data?.access_token) {
      setStoredTokens({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        token_type: data.token_type,
        expires_in: data.expires_in,
      });
    }
    return data;
  }

  async logout(): Promise<void> {
    const refreshToken = getStoredTokens()?.refresh_token;
    try {
      await this.request<void>(
        "/auth/logout",
        {
          method: "POST",
          // The API revokes the session identified by this token.
          body: refreshToken ? JSON.stringify({ refresh_token: refreshToken }) : undefined,
        },
        { skipAuthRefresh: true }
      );
    } finally {
      clearStoredTokens();
    }
  }

  async refresh(): Promise<RefreshResponse> {
    const existing = getStoredTokens();
    const data = await this.request<RefreshResponse>(
      "/auth/refresh",
      {
        method: "POST",
        body: existing?.refresh_token
          ? JSON.stringify({ refresh_token: existing.refresh_token })
          : undefined,
      },
      { skipAuthRefresh: true }
    );
    if (data?.access_token) {
      setStoredTokens({
        access_token: data.access_token,
        refresh_token: data.refresh_token ?? existing?.refresh_token,
        token_type: data.token_type ?? existing?.token_type,
        expires_in: data.expires_in ?? existing?.expires_in,
      });
    }
    return data;
  }

  async getMe(): Promise<User> {
    return this.request<User>("/auth/me");
  }

  async listProjects(): Promise<Project[]> {
    const data = await this.request<unknown>("/projects");
    return normalizeCollection<Project>(data);
  }

  async listProjectServices(projectId: string): Promise<ProjectService[]> {
    const data = await this.request<unknown>(`/projects/${encodeURIComponent(projectId)}/services`);
    return normalizeCollection<ProjectService>(data);
  }

  async listProjectIncidents(
    projectId: string,
    params: IncidentListParams = {}
  ): Promise<CursorPage<Incident>> {
    const searchParams = new URLSearchParams();
    if (params.state) searchParams.set("state", params.state);
    if (params.severity) searchParams.set("severity", params.severity);
    if (params.service) searchParams.set("service", params.service);
    if (params.search) searchParams.set("search", params.search);
    if (params.from) searchParams.set("from", params.from);
    if (params.sort) searchParams.set("sort", params.sort);
    if (params.order) searchParams.set("order", params.order);
    if (params.cursor) searchParams.set("cursor", params.cursor);
    if (typeof params.limit === "number") searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/projects/${encodeURIComponent(projectId)}/incidents${query ? `?${query}` : ""}`;
    const data = await this.request<unknown>(path);
    return normalizeCursorPage<Incident>(data);
  }

  async createIncident(
    projectId: string,
    payload: CreateIncidentRequest,
    idempotencyKey?: string
  ): Promise<Incident> {
    const headers: Record<string, string> = {};
    if (idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey;
    }
    return this.request<Incident>(`/projects/${encodeURIComponent(projectId)}/incidents`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
  }

  async getIncident(incidentId: string): Promise<Incident> {
    return this.request<Incident>(`/incidents/${encodeURIComponent(incidentId)}`);
  }

  async transitionIncidentState(
    incidentId: string,
    payload: TransitionIncidentStateRequest
  ): Promise<Incident> {
    return this.request<Incident>(`/incidents/${encodeURIComponent(incidentId)}/state`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  }

  async createIncidentReview(
    incidentId: string,
    payload: CreateReviewRequest
  ): Promise<ReviewDecisionRecord> {
    return this.request<ReviewDecisionRecord>(
      `/incidents/${encodeURIComponent(incidentId)}/reviews`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
  }

  // Investigations
  private normalizeInvestigationRun(raw: unknown): InvestigationRun {
    const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const findings =
      rec.findings && typeof rec.findings === "object"
        ? (rec.findings as Record<string, unknown>)
        : null;
    const rawStatus =
      typeof rec.status === "string"
        ? rec.status
        : typeof rec.state === "string"
          ? rec.state
          : "UNKNOWN";
    const status = rawStatus === "SUCCEEDED" ? "COMPLETED" : rawStatus;
    const result =
      (rec.result as InvestigationRun["result"]) ??
      (findings?.structured_output as InvestigationRun["result"]) ??
      null;
    const rawEvidence = Array.isArray(rec.evidence) ? rec.evidence : null;
    const enrichedResult =
      result && !result.evidence_registry && rawEvidence
        ? { ...result, evidence_registry: rawEvidence as NonNullable<InvestigationRun["result"]>["evidence_registry"] }
        : result;
    return {
      ...(rec as unknown as InvestigationRun),
      status,
      current_stage:
        typeof rec.current_stage === "string"
          ? rec.current_stage
          : typeof rec.stage === "string"
            ? rec.stage
            : null,
      result: enrichedResult,
    };
  }

  async listIncidentInvestigations(incidentId: string): Promise<InvestigationRun[]> {
    const data = await this.request<unknown>(
      `/incidents/${encodeURIComponent(incidentId)}/investigations`
    );
    const runs = normalizeCollection<unknown>(data).map((item) =>
      this.normalizeInvestigationRun(item)
    );
    const latest = runs[0];
    if (
      latest &&
      !latest.result &&
      latest.status !== "QUEUED" &&
      latest.status !== "RUNNING"
    ) {
      try {
        runs[0] = await this.getInvestigation(latest.id);
      } catch {
        // Keep summary run if detail fetch fails
      }
    }
    return runs;
  }

  async triggerInvestigation(
    incidentId: string,
    options?: { force?: boolean; idempotencyKey?: string }
  ): Promise<InvestigationRun> {
    const headers: Record<string, string> = {};
    if (options?.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }
    const raw = await this.request<unknown>(
      `/incidents/${encodeURIComponent(incidentId)}/investigations`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ force: Boolean(options?.force) }),
      }
    );
    return this.normalizeInvestigationRun(raw);
  }

  async getInvestigation(runId: string): Promise<InvestigationRun> {
    const raw = await this.request<unknown>(`/investigations/${encodeURIComponent(runId)}`);
    return this.normalizeInvestigationRun(raw);
  }

  async cancelInvestigation(runId: string): Promise<InvestigationRun> {
    const raw = await this.request<unknown>(
      `/investigations/${encodeURIComponent(runId)}/cancel`,
      { method: "POST" }
    );
    return this.normalizeInvestigationRun(raw);
  }

  /** Starts a fresh attempt. The failed run stays in the incident's history. */
  async retryInvestigation(incidentId: string): Promise<InvestigationRun> {
    return this.triggerInvestigation(incidentId, { force: true });
  }

  async askIncidentQuestion(
    incidentId: string,
    question: string
  ): Promise<FollowUpQuestionResponse> {
    const data = await this.request<
      Omit<FollowUpQuestionResponse, "citations"> & { citations?: Array<{ local_id: string }> }
    >(`/incidents/${encodeURIComponent(incidentId)}/follow-up`, {
      method: "POST",
      body: JSON.stringify({ question }),
    });
    return { ...data, citations: (data.citations ?? []).map((citation) => citation.local_id) };
  }

  async listIncidentReviews(incidentId: string): Promise<ReviewDecisionRecord[]> {
    const data = await this.request<unknown>(`/incidents/${encodeURIComponent(incidentId)}/reviews`);
    return normalizeCollection<ReviewDecisionRecord>(data);
  }

  async getIncidentReport(incidentId: string): Promise<IncidentReport> {
    return this.request<IncidentReport>(
      `/incidents/${encodeURIComponent(incidentId)}/report?format=json`
    );
  }

  async exportIncidentReport(
    incidentId: string,
    format: "markdown" | "json"
  ): Promise<string> {
    return this.request<string>(
      `/incidents/${encodeURIComponent(incidentId)}/report?format=${encodeURIComponent(format)}`,
      {},
      { rawText: true }
    );
  }

  // Telemetry & Evidence
  async searchLogs(
    projectId: string,
    params: LogSearchParams = {}
  ): Promise<CursorPage<TelemetryEvent>> {
    const searchParams = new URLSearchParams();
    if (params.environment) searchParams.set("environment", params.environment);
    if (params.service) searchParams.set("service", params.service);
    if (params.severity) searchParams.set("severity", params.severity);
    if (params.from) searchParams.set("from", params.from);
    if (params.to) searchParams.set("to", params.to);
    if (params.q) searchParams.set("q", params.q);
    if (params.trace_id) searchParams.set("trace_id", params.trace_id);
    if (params.cursor) searchParams.set("cursor", params.cursor);
    if (typeof params.limit === "number") searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/projects/${encodeURIComponent(projectId)}/logs${query ? `?${query}` : ""}`;
    const data = await this.request<unknown>(path);
    return normalizeCursorPage<TelemetryEvent>(data);
  }

  async getTrace(projectId: string, traceId: string): Promise<TraceCorrelationResult> {
    return this.request<TraceCorrelationResult>(
      `/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`
    );
  }

  // Knowledge
  async listKnowledgeSources(projectId: string): Promise<KnowledgeSource[]> {
    const data = await this.request<unknown>(`/projects/${encodeURIComponent(projectId)}/sources`);
    return normalizeCollection<KnowledgeSource>(data);
  }

  async createKnowledgeSource(
    projectId: string,
    payload: CreateKnowledgeSourceRequest
  ): Promise<KnowledgeSource> {
    return this.request<KnowledgeSource>(`/projects/${encodeURIComponent(projectId)}/sources`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async reindexKnowledgeSource(sourceId: string): Promise<KnowledgeSource> {
    return this.request<KnowledgeSource>(`/sources/${encodeURIComponent(sourceId)}/reindex`, {
      method: "POST",
    });
  }

  async searchKnowledge(
    projectId: string,
    params: KnowledgeSearchParams
  ): Promise<KnowledgeSearchResponse> {
    const searchParams = new URLSearchParams();
    searchParams.set("q", params.q);
    if (typeof params.limit === "number") searchParams.set("limit", String(params.limit));
    if (params.service_slug) searchParams.set("service_slug", params.service_slug);
    if (params.source_type) searchParams.set("source_type", params.source_type);
    return this.request<KnowledgeSearchResponse>(
      `/projects/${encodeURIComponent(projectId)}/knowledge/search?${searchParams.toString()}`
    );
  }

  // Evaluations
  async listEvaluations(): Promise<EvaluationSummaryItem[]> {
    const data = await this.request<unknown>("/evaluations");
    return normalizeCollection<EvaluationSummaryItem>(data);
  }

  // Simulator (authorized and forwarded by the platform API)
  private simulationPath(projectId: string, suffix = ""): string {
    return `/projects/${encodeURIComponent(projectId)}/simulation/runs${suffix}`;
  }

  async createDemoRun(projectId: string, payload: CreateDemoRunRequest): Promise<DemoRun> {
    return this.request<DemoRun>(this.simulationPath(projectId), {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async getDemoRun(projectId: string, runId: string): Promise<DemoRun> {
    return this.request<DemoRun>(this.simulationPath(projectId, `/${encodeURIComponent(runId)}`));
  }

  async injectDemoFault(
    projectId: string,
    runId: string,
    payload: InjectFaultRequest
  ): Promise<FaultInjectionResponse> {
    return this.request<FaultInjectionResponse>(
      this.simulationPath(projectId, `/${encodeURIComponent(runId)}/faults`),
      { method: "POST", body: JSON.stringify(payload) }
    );
  }

  async clearDemoFault(
    projectId: string,
    runId: string,
    faultId: string
  ): Promise<ClearFaultResponse> {
    return this.request<ClearFaultResponse>(
      this.simulationPath(
        projectId,
        `/${encodeURIComponent(runId)}/faults/${encodeURIComponent(faultId)}`
      ),
      { method: "DELETE" }
    );
  }

  async stopDemoRun(projectId: string, runId: string): Promise<DemoRun> {
    return this.request<DemoRun>(
      this.simulationPath(projectId, `/${encodeURIComponent(runId)}/stop`),
      { method: "POST" }
    );
  }

  // Insights
  async getProjectInsights(projectId: string, range: InsightRange): Promise<ProjectInsights> {
    return this.request<ProjectInsights>(
      `/projects/${encodeURIComponent(projectId)}/insights?range=${range}`
    );
  }

  async getKnowledgeSource(projectId: string, sourceId: string): Promise<KnowledgeSourceDetail> {
    return this.request<KnowledgeSourceDetail>(
      `/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}`
    );
  }

  // Administration
  async listIngestionKeys(projectId: string): Promise<IngestionKey[]> {
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/ingestion-keys`
    );
    return normalizeCollection<IngestionKey>(data);
  }

  async createIngestionKey(projectId: string, name: string): Promise<IngestionKey> {
    return this.request<IngestionKey>(`/projects/${encodeURIComponent(projectId)}/ingestion-keys`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  }

  async revokeIngestionKey(projectId: string, keyId: string): Promise<void> {
    await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/ingestion-keys/${encodeURIComponent(keyId)}`,
      { method: "DELETE" }
    );
  }

  async listAuditEvents(projectId: string, cursor?: string): Promise<CursorPage<AuditEvent>> {
    const query = new URLSearchParams({ limit: "25" });
    if (cursor) query.set("cursor", cursor);
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/audit?${query.toString()}`
    );
    return normalizeCursorPage<AuditEvent>(data);
  }

  async createProject(payload: { name: string; slug: string; environment: string; workspace_id?: string }): Promise<Project> {
    return this.request<Project>("/projects", { method: "POST", body: JSON.stringify(payload) });
  }

  async createProjectService(
    projectId: string,
    payload: { slug: string; display_name: string; environment: string }
  ): Promise<ProjectService> {
    return this.request<ProjectService>(`/projects/${encodeURIComponent(projectId)}/services`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  // Infrastructure & Event Sources
  async listEventSources(projectId: string): Promise<EventSource[]> {
    const data = await this.request<unknown>(`/projects/${encodeURIComponent(projectId)}/event-sources`);
    return normalizeCollection<EventSource>(data);
  }

  async createEventSource(
    projectId: string,
    payload: CreateEventSourceRequest
  ): Promise<CreatedEventSourceKey> {
    return this.request<CreatedEventSourceKey>(
      `/projects/${encodeURIComponent(projectId)}/event-sources`,
      { method: "POST", body: JSON.stringify(payload) }
    );
  }

  async rotateEventSourceKey(projectId: string, sourceId: string): Promise<RotatedEventSourceKey> {
    return this.request<RotatedEventSourceKey>(
      `/projects/${encodeURIComponent(projectId)}/event-sources/${encodeURIComponent(sourceId)}/rotate`,
      { method: "POST" }
    );
  }

  async revokeEventSource(projectId: string, sourceId: string): Promise<{ id: string; revoked: boolean }> {
    return this.request<{ id: string; revoked: boolean }>(
      `/projects/${encodeURIComponent(projectId)}/event-sources/${encodeURIComponent(sourceId)}`,
      { method: "DELETE" }
    );
  }

  async listInfraEvents(
    projectId: string,
    params: InfraEventFilters = {}
  ): Promise<CursorPage<InfraEvent>> {
    const searchParams = new URLSearchParams();
    if (params.source_type) searchParams.set("source_type", params.source_type);
    if (params.service) searchParams.set("service", params.service);
    if (params.severity) searchParams.set("severity", params.severity);
    if (params.category) searchParams.set("category", params.category);
    if (params.q) searchParams.set("q", params.q);
    if (params.from) searchParams.set("from", params.from);
    if (params.to) searchParams.set("to", params.to);
    if (params.cursor) searchParams.set("cursor", params.cursor);
    if (typeof params.limit === "number") searchParams.set("limit", String(params.limit));
    const query = searchParams.toString();
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/events${query ? `?${query}` : ""}`
    );
    return normalizeCursorPage<InfraEvent>(data);
  }

  async getInfraEvent(projectId: string, eventId: string): Promise<InfraEventDetail> {
    return this.request<InfraEventDetail>(`/projects/${encodeURIComponent(projectId)}/infrastructure/events/${encodeURIComponent(eventId)}`);
  }

  async listIncidentInfraEvents(incidentId: string): Promise<IncidentInfraEvents> {
    return this.request<IncidentInfraEvents>(`/incidents/${encodeURIComponent(incidentId)}/infrastructure-events`);
  }

  async listDeployments(
    projectId: string,
    params: DeploymentFilters = {}
  ): Promise<DeploymentRecord[]> {
    const searchParams = new URLSearchParams();
    if (params.service) searchParams.set("service", params.service);
    if (params.from) searchParams.set("from", params.from);
    if (params.to) searchParams.set("to", params.to);
    const query = searchParams.toString();
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/deployments${query ? `?${query}` : ""}`
    );
    return normalizeCollection<DeploymentRecord>(data);
  }

  async queryMetric(
    projectId: string,
    params: { metric: MetricName; service?: string; range?: TimeRange; from?: string; to?: string }
  ): Promise<MetricResult> {
    const searchParams = new URLSearchParams({ metric: params.metric });
    if (params.service) searchParams.set("service", params.service);
    if (params.from) searchParams.set("from", params.from);
    if (params.to) searchParams.set("to", params.to);
    if (!params.from && !params.to && params.range) searchParams.set("range", params.range);
    return this.request<MetricResult>(
      `/projects/${encodeURIComponent(projectId)}/metrics?${searchParams.toString()}`
    );
  }

  // Topology
  async getTopology(
    projectId: string,
    params: { range?: TimeRange; from?: string; to?: string } = {}
  ): Promise<Topology> {
    const searchParams = new URLSearchParams();
    if (params.from) searchParams.set("from", params.from);
    if (params.to) searchParams.set("to", params.to);
    if (!params.from && !params.to) searchParams.set("range", params.range ?? "1h");
    return this.request<Topology>(
      `/projects/${encodeURIComponent(projectId)}/topology?${searchParams.toString()}`
    );
  }

  // Trace Spans
  async searchTraces(
    projectId: string,
    params: TraceSearchParams = {}
  ): Promise<TraceSummary[]> {
    const searchParams = new URLSearchParams();
    if (params.from) searchParams.set("from", params.from);
    if (params.to) searchParams.set("to", params.to);
    if (params.service) searchParams.set("service", params.service);
    if (params.outcome === "error") searchParams.set("outcome", "error");
    if (typeof params.min_duration_ms === "number" && params.min_duration_ms > 0) {
      searchParams.set("min_duration_ms", String(params.min_duration_ms));
    }
    if (typeof params.limit === "number") searchParams.set("limit", String(params.limit));
    const query = searchParams.toString();
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/traces${query ? `?${query}` : ""}`
    );
    return normalizeCollection<TraceSummary>(data);
  }

  async getTraceSpans(projectId: string, traceId: string): Promise<TraceSpansResponse> {
    return this.request<TraceSpansResponse>(
      `/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}/spans`
    );
  }

  // Investigation steps
  async getInvestigationSteps(investigationId: string): Promise<InvestigationStep[]> {
    const data = await this.request<unknown>(
      `/investigations/${encodeURIComponent(investigationId)}/steps`
    );
    return normalizeCollection<InvestigationStep>(data);
  }

  // Incident Conversations
  async listIncidentConversations(incidentId: string): Promise<IncidentConversation[]> {
    const data = await this.request<unknown>(
      `/incidents/${encodeURIComponent(incidentId)}/conversations`
    );
    return normalizeCollection<IncidentConversation>(data);
  }

  async createIncidentConversation(incidentId: string): Promise<IncidentConversation> {
    return this.request<IncidentConversation>(
      `/incidents/${encodeURIComponent(incidentId)}/conversations`,
      { method: "POST" }
    );
  }

  async listConversationMessages(
    incidentId: string,
    conversationId: string
  ): Promise<ConversationMessage[]> {
    const data = await this.request<unknown>(
      `/incidents/${encodeURIComponent(incidentId)}/conversations/${encodeURIComponent(conversationId)}/messages`
    );
    return normalizeCollection<ConversationMessage>(data);
  }

  async sendConversationMessage(
    incidentId: string,
    conversationId: string,
    content: string
  ): Promise<ConversationSendResponse> {
    return this.request<ConversationSendResponse>(
      `/incidents/${encodeURIComponent(incidentId)}/conversations/${encodeURIComponent(conversationId)}/messages`,
      { method: "POST", body: JSON.stringify({ content }) }
    );
  }

  // Memory
  async recordIncidentMemory(
    incidentId: string,
    payload: RecordMemoryRequest = {}
  ): Promise<IncidentMemoryRecord> {
    return this.request<IncidentMemoryRecord>(
      `/incidents/${encodeURIComponent(incidentId)}/memory`,
      { method: "POST", body: JSON.stringify(payload) }
    );
  }

  async listProjectMemory(
    projectId: string,
    params: { trust?: MemoryTrust | ""; service?: string; limit?: number } = {}
  ): Promise<IncidentMemoryRecord[]> {
    const searchParams = new URLSearchParams();
    if (params.trust) searchParams.set("trust", params.trust);
    if (params.service) searchParams.set("service", params.service);
    if (typeof params.limit === "number") searchParams.set("limit", String(params.limit));
    const query = searchParams.toString();
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/memory${query ? `?${query}` : ""}`
    );
    return normalizeCollection<IncidentMemoryRecord>(data);
  }

  async updateMemoryTrust(
    projectId: string,
    memoryId: string,
    payload: { trust: "superseded" | "rejected"; reason: string }
  ): Promise<IncidentMemoryRecord> {
    return this.request<IncidentMemoryRecord>(
      `/projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(memoryId)}`,
      { method: "PATCH", body: JSON.stringify(payload) }
    );
  }

  // Postmortems
  async listPostmortems(incidentId: string): Promise<PostmortemRecord[]> {
    const data = await this.request<unknown>(
      `/incidents/${encodeURIComponent(incidentId)}/postmortems`
    );
    return normalizeCollection<PostmortemRecord>(data);
  }

  async generatePostmortem(incidentId: string): Promise<PostmortemRecord> {
    return this.request<PostmortemRecord>(
      `/incidents/${encodeURIComponent(incidentId)}/postmortems`,
      { method: "POST" }
    );
  }

  async savePostmortem(incidentId: string, body: PostmortemBody): Promise<PostmortemRecord> {
    return this.request<PostmortemRecord>(
      `/incidents/${encodeURIComponent(incidentId)}/postmortems`,
      { method: "PUT", body: JSON.stringify(body) }
    );
  }

  async exportPostmortem(
    incidentId: string,
    version: number,
    format: "markdown" | "json"
  ): Promise<string> {
    return this.request<string>(
      `/incidents/${encodeURIComponent(incidentId)}/postmortems/${version}/export?format=${encodeURIComponent(format)}`,
      {},
      { rawText: true }
    );
  }

  // SLOs & Reliability
  async listSlos(projectId: string): Promise<SloRecord[]> {
    const data = await this.request<unknown>(`/projects/${encodeURIComponent(projectId)}/slos`);
    return normalizeCollection<SloRecord>(data);
  }

  async getSlosReport(projectId: string): Promise<SloReportItem[]> {
    const data = await this.request<unknown>(`/projects/${encodeURIComponent(projectId)}/slos/report`);
    return normalizeCollection<SloReportItem>(data);
  }

  async createSlo(projectId: string, payload: CreateSloRequest): Promise<SloRecord> {
    return this.request<SloRecord>(`/projects/${encodeURIComponent(projectId)}/slos`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async deleteSlo(projectId: string, sloId: string): Promise<{ deleted: true; id: string }> {
    return this.request<{ deleted: true; id: string }>(
      `/projects/${encodeURIComponent(projectId)}/slos/${encodeURIComponent(sloId)}`,
      { method: "DELETE" }
    );
  }

  async getReliabilitySummary(
    projectId: string,
    range: ReliabilityRange = "24h"
  ): Promise<ReliabilitySummary> {
    return this.request<ReliabilitySummary>(
      `/projects/${encodeURIComponent(projectId)}/reliability?range=${encodeURIComponent(range)}`
    );
  }

  // Notifications
  async listNotificationChannels(projectId: string): Promise<NotificationChannelRecord[]> {
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/notification-channels`
    );
    return normalizeCollection<NotificationChannelRecord>(data);
  }

  async createNotificationChannel(
    projectId: string,
    payload: CreateNotificationChannelRequest
  ): Promise<NotificationChannelRecord> {
    return this.request<NotificationChannelRecord>(
      `/projects/${encodeURIComponent(projectId)}/notification-channels`,
      { method: "POST", body: JSON.stringify(payload) }
    );
  }

  async updateNotificationChannel(
    projectId: string,
    channelId: string,
    payload: UpdateNotificationChannelRequest
  ): Promise<NotificationChannelRecord> {
    return this.request<NotificationChannelRecord>(
      `/projects/${encodeURIComponent(projectId)}/notification-channels/${encodeURIComponent(channelId)}`,
      { method: "PATCH", body: JSON.stringify(payload) }
    );
  }

  async deleteNotificationChannel(
    projectId: string,
    channelId: string
  ): Promise<{ deleted: true; id: string }> {
    return this.request<{ deleted: true; id: string }>(
      `/projects/${encodeURIComponent(projectId)}/notification-channels/${encodeURIComponent(channelId)}`,
      { method: "DELETE" }
    );
  }

  async listNotificationDeliveries(
    projectId: string,
    limit = 50
  ): Promise<NotificationDeliveryRecord[]> {
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/notification-deliveries?limit=${limit}`
    );
    return normalizeCollection<NotificationDeliveryRecord>(data);
  }

  // Evaluation comparisons
  async listEvaluationComparisons(projectId: string): Promise<EvaluationComparison[]> {
    const data = await this.request<unknown>(
      `/projects/${encodeURIComponent(projectId)}/evaluations/comparisons`
    );
    return normalizeCollection<EvaluationComparison>(data);
  }
}

export const apiClient = new ApiClient();
