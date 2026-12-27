import { randomUUID } from 'node:crypto';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';

export interface DbUser {
  id: string;
  email: string;
  password_hash: string;
  status: 'active' | 'disabled';
  created_at: string;
}

export interface DbRefreshSession {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
}

export interface DbWorkspace {
  id: string;
  name: string;
  created_at: string;
}

export interface DbMembership {
  id: string;
  user_id: string;
  workspace_id: string;
  role: 'admin' | 'incident_lead' | 'engineer';
  capabilities: string[];
  created_at: string;
}

export interface DbProject {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  environment: string;
  settings_version: number;
  created_at: string;
}

export interface DbService {
  id: string;
  project_id: string;
  slug: string;
  display_name: string;
  environment: string;
  repository_mapping: string | null;
  dependencies: string[];
  created_at: string;
}

export interface DbIngestionKey {
  id: string;
  project_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
  created_by: string | null;
  created_at: string;
}

export interface DbIncident {
  id: string;
  project_id: string;
  fingerprint: string;
  title: string;
  state: string;
  severity: string;
  origin: string;
  affected_services: string[];
  occurrence_count: number;
  version: number;
  opened_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  created_by: string | null;
}

export interface DbReview {
  id: string;
  project_id: string;
  incident_id: string;
  investigation_id: string | null;
  actor_id: string;
  decision: string;
  revised_summary: string | null;
  reason: string;
  incident_version: number;
  created_at: string;
}

export interface DbAuditEvent {
  id: string;
  workspace_id: string | null;
  project_id: string | null;
  actor_id: string | null;
  actor_type: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface DbIdempotencyKey {
  key: string;
  project_id: string | null;
  actor_id: string | null;
  route: string;
  request_hash: string;
  response_status: number;
  response_body: unknown;
  expires_at: string;
}

export class InMemoryDatabaseService {
  public healthy = true;
  public users: DbUser[] = [];
  public refreshSessions: DbRefreshSession[] = [];
  public workspaces: DbWorkspace[] = [];
  public memberships: DbMembership[] = [];
  public projects: DbProject[] = [];
  public services: DbService[] = [];
  public ingestionKeys: DbIngestionKey[] = [];
  public incidents: DbIncident[] = [];
  public reviews: DbReview[] = [];
  public auditEvents: DbAuditEvent[] = [];
  public idempotencyKeys: DbIdempotencyKey[] = [];
  private timeCounter = 0;

  private nextIso(): string {
    this.timeCounter += 1000;
    return new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + this.timeCounter).toISOString();
  }

  async ping(): Promise<boolean> {
    return this.healthy;
  }

  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const fakeClient = {
      query: <R extends QueryResultRow = QueryResultRow>(
        text: string,
        params?: unknown[],
      ) => this.query<R>(text, params),
    } as unknown as PoolClient;
    return fn(fakeClient);
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    const result = this.execute(sql, params);
    return {
      rows: result.rows as T[],
      rowCount: result.rowCount ?? result.rows.length,
      command: 'SELECT',
      oid: 0,
      fields: [],
    };
  }

  private execute(
    sql: string,
    params: unknown[],
  ): { rows: unknown[]; rowCount?: number } {
    if (sql === 'SELECT 1') {
      return { rows: [{ '?column?': 1 }] };
    }

    // Users
    if (sql.startsWith('SELECT id, email, password_hash, status FROM platform.users')) {
      const email = String(params[0]).toLowerCase();
      return {
        rows: this.users.filter((u) => u.email.toLowerCase() === email).slice(0, 1),
      };
    }

    if (sql.startsWith('SELECT id, email, status FROM platform.users')) {
      const id = String(params[0]);
      return { rows: this.users.filter((u) => u.id === id).slice(0, 1) };
    }

    if (sql.startsWith('SELECT workspace_id, role, capabilities FROM platform.memberships')) {
      const userId = String(params[0]);
      return { rows: this.memberships.filter((m) => m.user_id === userId) };
    }

    // Refresh sessions
    if (sql.startsWith('INSERT INTO platform.refresh_sessions')) {
      const row: DbRefreshSession = {
        id: randomUUID(),
        user_id: String(params[0]),
        token_hash: String(params[1]),
        expires_at: String(params[2]),
        revoked_at: null,
        created_at: this.nextIso(),
      };
      this.refreshSessions.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.startsWith('SELECT rs.id, rs.user_id, rs.expires_at, rs.revoked_at, u.email, u.status AS user_status FROM platform.refresh_sessions')) {
      const tokenHash = String(params[0]);
      const session = this.refreshSessions.find((s) => s.token_hash === tokenHash);
      if (!session) return { rows: [] };
      const user = this.users.find((u) => u.id === session.user_id);
      if (!user) return { rows: [] };
      return {
        rows: [
          {
            id: session.id,
            user_id: session.user_id,
            expires_at: session.expires_at,
            revoked_at: session.revoked_at,
            email: user.email,
            user_status: user.status,
          },
        ],
      };
    }

    if (sql.startsWith('UPDATE platform.refresh_sessions SET revoked_at = now() WHERE id = $1')) {
      const id = String(params[0]);
      const session = this.refreshSessions.find((s) => s.id === id && s.revoked_at === null);
      if (!session) return { rows: [], rowCount: 0 };
      session.revoked_at = new Date().toISOString();
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE platform.refresh_sessions SET revoked_at = now() WHERE user_id = $1')) {
      const userId = String(params[0]);
      let count = 0;
      for (const s of this.refreshSessions) {
        if (s.user_id === userId && s.revoked_at === null) {
          s.revoked_at = new Date().toISOString();
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (sql.startsWith('UPDATE platform.refresh_sessions SET revoked_at = now() WHERE token_hash = $1')) {
      const tokenHash = String(params[0]);
      let count = 0;
      for (const s of this.refreshSessions) {
        if (s.token_hash === tokenHash && s.revoked_at === null) {
          s.revoked_at = new Date().toISOString();
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    // RBAC membership lookups
    if (sql.includes("settings->>'read_only'")) return { rows: [], rowCount: 0 } as never;
    if (sql.startsWith('SELECT p.id AS project_id, p.workspace_id, m.role FROM platform.projects p JOIN platform.memberships m')) {
      const projectId = String(params[0]);
      const userId = String(params[1]);
      const project = this.projects.find((p) => p.id === projectId);
      if (!project) return { rows: [] };
      const membership = this.memberships.find(
        (m) => m.workspace_id === project.workspace_id && m.user_id === userId,
      );
      if (!membership) return { rows: [] };
      return {
        rows: [
          {
            project_id: project.id,
            workspace_id: project.workspace_id,
            role: membership.role,
          },
        ],
      };
    }

    if (sql.startsWith('SELECT i.project_id, p.workspace_id, m.role FROM platform.incidents i JOIN platform.projects p')) {
      const incidentId = String(params[0]);
      const userId = String(params[1]);
      const incident = this.incidents.find((i) => i.id === incidentId);
      if (!incident) return { rows: [] };
      const project = this.projects.find((p) => p.id === incident.project_id);
      if (!project) return { rows: [] };
      const membership = this.memberships.find(
        (m) => m.workspace_id === project.workspace_id && m.user_id === userId,
      );
      if (!membership) return { rows: [] };
      return {
        rows: [
          {
            project_id: project.id,
            workspace_id: project.workspace_id,
            role: membership.role,
          },
        ],
      };
    }

    // Projects list
    if (sql.startsWith('SELECT p.id, p.workspace_id, p.name, p.slug, p.environment, p.settings_version, m.role, p.created_at FROM platform.projects')) {
      const userId = String(params[0]);
      const userMemberships = this.memberships.filter((m) => m.user_id === userId);
      const rows = this.projects
        .map((p) => {
          const m = userMemberships.find((mem) => mem.workspace_id === p.workspace_id);
          return m ? { ...p, role: m.role } : null;
        })
        .filter((x): x is DbProject & { role: 'admin' | 'incident_lead' | 'engineer' } => x !== null);
      return { rows };
    }

    // Services
    if (sql.startsWith('SELECT id, project_id, slug, display_name, environment, repository_mapping, dependencies, created_at FROM platform.services')) {
      const projectId = String(params[0]);
      return {
        rows: this.services
          .filter((s) => s.project_id === projectId)
          .sort((a, b) => a.slug.localeCompare(b.slug)),
      };
    }

    if (sql.startsWith('INSERT INTO platform.services')) {
      const [projectId, slug, displayName, environment, repoMapping, dependencies] = params;
      const dup = this.services.find(
        (s) =>
          s.project_id === projectId &&
          s.slug === slug &&
          s.environment === environment,
      );
      if (dup) {
        const err = new Error('duplicate key') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      const row: DbService = {
        id: randomUUID(),
        project_id: String(projectId),
        slug: String(slug),
        display_name: String(displayName),
        environment: String(environment),
        repository_mapping: repoMapping ? String(repoMapping) : null,
        dependencies: Array.isArray(dependencies) ? (dependencies as string[]) : [],
        created_at: this.nextIso(),
      };
      this.services.push(row);
      return { rows: [row], rowCount: 1 };
    }

    // Ingestion keys
    if (sql.startsWith('SELECT id, project_id, name, key_prefix, scopes, expires_at, revoked_at, created_by, created_at FROM platform.ingestion_keys')) {
      const projectId = String(params[0]);
      return {
        rows: this.ingestionKeys
          .filter((k) => k.project_id === projectId)
          .sort((a, b) => b.created_at.localeCompare(a.created_at)),
      };
    }

    if (sql.startsWith('INSERT INTO platform.ingestion_keys')) {
      const [projectId, name, keyPrefix, keyHash, scopes, expiresAt, createdBy] = params;
      const row: DbIngestionKey = {
        id: randomUUID(),
        project_id: String(projectId),
        name: String(name),
        key_prefix: String(keyPrefix),
        key_hash: String(keyHash),
        scopes: scopes as string[],
        expires_at: expiresAt ? String(expiresAt) : null,
        revoked_at: null,
        created_by: createdBy ? String(createdBy) : null,
        created_at: this.nextIso(),
      };
      this.ingestionKeys.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE platform.ingestion_keys SET revoked_at = now()')) {
      const [keyId, projectId] = params;
      const key = this.ingestionKeys.find(
        (k) => k.id === keyId && k.project_id === projectId && k.revoked_at === null,
      );
      if (!key) return { rows: [], rowCount: 0 };
      key.revoked_at = new Date().toISOString();
      return { rows: [{ id: key.id, revoked_at: key.revoked_at }], rowCount: 1 };
    }

    // Idempotency keys
    if (sql.startsWith('SELECT request_hash, response_status, response_body, expires_at FROM platform.idempotency_keys')) {
      const [key, route] = params;
      return {
        rows: this.idempotencyKeys.filter((k) => k.key === key && k.route === route).slice(0, 1),
      };
    }

    if (sql.startsWith('INSERT INTO platform.idempotency_keys')) {
      const [key, projectId, actorId, route, requestHash, responseStatus, responseBodyJson, expiresAt] = params;
      const exists = this.idempotencyKeys.find(
        (k) => k.key === key && k.route === route && k.request_hash === requestHash,
      );
      if (!exists) {
        this.idempotencyKeys.push({
          key: String(key),
          project_id: projectId ? String(projectId) : null,
          actor_id: actorId ? String(actorId) : null,
          route: String(route),
          request_hash: String(requestHash),
          response_status: Number(responseStatus),
          response_body: JSON.parse(String(responseBodyJson)),
          expires_at: String(expiresAt),
        });
      }
      return { rows: [], rowCount: 1 };
    }

    // Incidents
    if (sql.startsWith('INSERT INTO platform.incidents')) {
      const [projectId, fingerprint, title, severity, origin, affectedServices, createdBy] = params;
      const activeDup = this.incidents.find(
        (i) =>
          i.project_id === projectId &&
          i.fingerprint === fingerprint &&
          i.state !== 'RESOLVED' &&
          i.state !== 'DISMISSED',
      );
      if (activeDup) {
        const err = new Error('duplicate active incident') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      const now = this.nextIso();
      const row: DbIncident = {
        id: randomUUID(),
        project_id: String(projectId),
        fingerprint: String(fingerprint),
        title: String(title),
        state: 'OPEN',
        severity: String(severity),
        origin: String(origin),
        affected_services: affectedServices as string[],
        occurrence_count: 1,
        version: 1,
        opened_at: now,
        last_seen_at: now,
        resolved_at: null,
        created_by: createdBy ? String(createdBy) : null,
      };
      this.incidents.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.startsWith('SELECT id, project_id, fingerprint, title, state, severity, origin, affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at FROM platform.incidents WHERE id = $1 AND project_id = $2')) {
      const [id, projectId] = params;
      return {
        rows: this.incidents
          .filter((i) => i.id === id && i.project_id === projectId)
          .slice(0, 1),
      };
    }

    if (sql.startsWith('SELECT id, project_id, fingerprint, title, state, severity, origin, affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at FROM platform.incidents WHERE project_id = $1')) {
      const projectId = String(params[0]);
      let items = this.incidents.filter((i) => i.project_id === projectId);

      // Parse filter values from clauses
      const stateMatch = sql.match(/state = \$(\d+)/);
      if (stateMatch) {
        const val = params[Number(stateMatch[1]) - 1];
        items = items.filter((i) => i.state === val);
      }
      const sevMatch = sql.match(/severity = \$(\d+)/);
      if (sevMatch) {
        const val = params[Number(sevMatch[1]) - 1];
        items = items.filter((i) => i.severity === val);
      }
      const svcMatch = sql.match(/\$(\d+) = ANY\(affected_services\)/);
      if (svcMatch) {
        const val = String(params[Number(svcMatch[1]) - 1]);
        items = items.filter((i) => i.affected_services.includes(val));
      }
      const searchMatch = sql.match(/\(title ILIKE \$(\d+) OR fingerprint ILIKE \$\d+\)/);
      if (searchMatch) {
        const raw = String(params[Number(searchMatch[1]) - 1]).replace(/^%|%$/g, '').toLowerCase();
        items = items.filter(
          (i) =>
            i.title.toLowerCase().includes(raw) ||
            i.fingerprint.toLowerCase().includes(raw),
        );
      }
      const cursorMatch = sql.match(/\(last_seen_at, id\) < \(\$(\d+)::timestamptz, \$(\d+)::uuid\)/);
      if (cursorMatch) {
        const ts = String(params[Number(cursorMatch[1]) - 1]);
        const id = String(params[Number(cursorMatch[2]) - 1]);
        items = items.filter(
          (i) =>
            i.last_seen_at < ts || (i.last_seen_at === ts && i.id < id),
        );
      }

      items.sort((a, b) => {
        if (b.last_seen_at !== a.last_seen_at) {
          return b.last_seen_at.localeCompare(a.last_seen_at);
        }
        return b.id.localeCompare(a.id);
      });

      const limit = Number(params[params.length - 1]);
      return { rows: items.slice(0, limit) };
    }

    if (sql.startsWith('UPDATE platform.incidents SET state = $1')) {
      const [targetState, id, projectId, expectedVersion] = params;
      const inc = this.incidents.find(
        (i) =>
          i.id === id &&
          i.project_id === projectId &&
          i.version === Number(expectedVersion),
      );
      if (!inc) return { rows: [], rowCount: 0 };
      inc.state = String(targetState);
      inc.version += 1;
      if (targetState === 'RESOLVED' || targetState === 'DISMISSED') {
        inc.resolved_at = new Date().toISOString();
      } else if (targetState === 'OPEN') {
        inc.resolved_at = null;
      }
      return { rows: [{ ...inc }], rowCount: 1 };
    }

    if (sql.startsWith('SELECT id, version FROM platform.incidents WHERE id = $1 AND project_id = $2')) {
      const [id, projectId] = params;
      const inc = this.incidents.find((i) => i.id === id && i.project_id === projectId);
      return { rows: inc ? [{ id: inc.id, version: inc.version }] : [] };
    }

    if (sql.startsWith('SELECT id FROM platform.investigations WHERE incident_id = $1 AND project_id = $2')) {
      return { rows: [] };
    }

    // Reviews
    if (sql.startsWith('INSERT INTO platform.reviews')) {
      const hasInvestigationId = params.length >= 8;
      const projectId = params[0];
      const incidentId = params[1];
      const investigationId = hasInvestigationId ? params[2] : null;
      const actorId = hasInvestigationId ? params[3] : params[2];
      const decision = hasInvestigationId ? params[4] : params[3];
      const revisedSummary = hasInvestigationId ? params[5] : params[4];
      const reason = hasInvestigationId ? params[6] : params[5];
      const incidentVersion = hasInvestigationId ? params[7] : params[6];
      const row: DbReview = {
        id: randomUUID(),
        project_id: String(projectId),
        incident_id: String(incidentId),
        investigation_id: investigationId ? String(investigationId) : null,
        actor_id: String(actorId),
        decision: String(decision),
        revised_summary: revisedSummary ? String(revisedSummary) : null,
        reason: String(reason),
        incident_version: Number(incidentVersion),
        created_at: this.nextIso(),
      };
      this.reviews.push(row);
      return { rows: [row], rowCount: 1 };
    }

    // Audit events
    if (sql.startsWith('INSERT INTO platform.audit_events')) {
      const [workspaceId, projectId, actorId, actorType, action, resourceType, resourceId, metadataJson] = params;
      const row: DbAuditEvent = {
        id: randomUUID(),
        workspace_id: workspaceId ? String(workspaceId) : null,
        project_id: projectId ? String(projectId) : null,
        actor_id: actorId ? String(actorId) : null,
        actor_type: String(actorType),
        action: String(action),
        resource_type: String(resourceType),
        resource_id: resourceId ? String(resourceId) : null,
        metadata: JSON.parse(String(metadataJson)) as Record<string, unknown>,
        created_at: this.nextIso(),
      };
      this.auditEvents.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.startsWith('SELECT id, workspace_id, project_id, actor_id, actor_type, action, resource_type, resource_id, metadata, created_at FROM platform.audit_events')) {
      const projectId = String(params[0]);
      let items = this.auditEvents.filter((e) => e.project_id === projectId);
      const cursorMatch = sql.match(/\(created_at, id\) < \(\$(\d+)::timestamptz, \$(\d+)::uuid\)/);
      if (cursorMatch) {
        const ts = String(params[Number(cursorMatch[1]) - 1]);
        const id = String(params[Number(cursorMatch[2]) - 1]);
        items = items.filter(
          (e) => e.created_at < ts || (e.created_at === ts && e.id < id),
        );
      }
      items.sort((a, b) => {
        if (b.created_at !== a.created_at) {
          return b.created_at.localeCompare(a.created_at);
        }
        return b.id.localeCompare(a.id);
      });
      const limit = Number(params[params.length - 1]);
      return { rows: items.slice(0, limit) };
    }

    throw new Error(`Unhandled SQL in InMemoryDatabaseService: ${sql}`);
  }
}
