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

export interface CursorPage<T> {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
}

export type ServiceHealthStatus = "healthy" | "degraded" | "down" | "unknown";

export interface ProjectService {
  id: string;
  project_id: string;
  name: string;
  slug?: string;
  environment?: string;
  status: ServiceHealthStatus;
  last_heartbeat_at?: string | null;
  version?: string | null;
  owner_team?: string | null;
}

export interface Project {
  id: string;
  name: string;
  slug?: string;
  environment?: string;
  role?: string;
  created_at?: string;
}

export interface User {
  id: string;
  email: string;
  name?: string;
  role?: string;
  projects?: Project[];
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

export interface IncidentListParams {
  state?: IncidentState | "";
  severity?: IncidentSeverity | "";
  search?: string;
  cursor?: string;
  limit?: number;
}
