import type {
  ApiError,
  AuthTokens,
  CursorPage,
  Incident,
  IncidentListParams,
  LoginRequest,
  LoginResponse,
  Project,
  ProjectService,
  RefreshResponse,
  User,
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
    options: { skipAuthRefresh?: boolean } = {}
  ): Promise<T> {
    const url = `${this.getBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/json");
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
        return this.request<T>(path, init, { skipAuthRefresh: true });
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
    try {
      await this.request<void>(
        "/auth/logout",
        {
          method: "POST",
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
    if (params.search) searchParams.set("search", params.search);
    if (params.cursor) searchParams.set("cursor", params.cursor);
    if (typeof params.limit === "number") searchParams.set("limit", String(params.limit));

    const query = searchParams.toString();
    const path = `/projects/${encodeURIComponent(projectId)}/incidents${query ? `?${query}` : ""}`;
    const data = await this.request<unknown>(path);
    return normalizeCursorPage<Incident>(data);
  }

  async getIncident(incidentId: string): Promise<Incident> {
    return this.request<Incident>(`/incidents/${encodeURIComponent(incidentId)}`);
  }
}

export const apiClient = new ApiClient();
