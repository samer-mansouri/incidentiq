import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import request from 'supertest';
import { AuditModule } from '../src/audit/audit.module';
import { AuthModule } from '../src/auth/auth.module';
import { ApiErrorFilter } from '../src/common/api-error.filter';
import { DatabaseModule } from '../src/database/database.module';
import { DatabaseService } from '../src/database/database.service';
import { IncidentsModule } from '../src/incidents/incidents.module';
import { InternalModule } from '../src/internal/internal.module';
import { InvestigationsModule } from '../src/investigations/investigations.module';
import { ReportsModule } from '../src/reports/reports.module';

class MockInvestigationDb {
  users: Array<{ id: string; email: string; password_hash: string; status: string }> = [];
  workspaces: Array<{ id: string; name: string }> = [];
  memberships: Array<{ id: string; user_id: string; workspace_id: string; role: string; capabilities: string[] }> = [];
  projects: Array<{ id: string; workspace_id: string; name: string; slug: string; environment: string }> = [];
  incidents: Array<{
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
  }> = [];
  alerts: Array<{
    id: string;
    project_id: string;
    alert_key: string;
    fingerprint: string;
    severity: string;
    summary: string;
    evidence: Record<string, unknown>;
    created_at: string;
  }> = [];
  incidentAlerts: Array<{ project_id: string; incident_id: string; alert_id: string }> = [];
  knowledgeSources: Array<{
    id: string;
    project_id: string;
    status: string;
    active_revision_id: string | null;
    created_at: string;
  }> = [];
  chunks: Array<{
    id: string;
    project_id: string;
    source_id: string;
    revision_id: string;
    service_slug: string | null;
    source_type: string;
    path: string;
    line_start: number | null;
    line_end: number | null;
    symbol: string | null;
    heading: string | null;
    text_hash: string;
    text: string;
    created_at: string;
  }> = [];
  telemetryEvents: Array<{
    id: string;
    project_id: string;
    event_id: string;
    service_slug: string;
    environment: string;
    event_time: string;
    severity: string;
    message: string;
    trace_id: string | null;
    span_id: string | null;
    request_id: string | null;
    attributes: Record<string, unknown>;
  }> = [];
  detectorWindows: Array<{
    id: string;
    project_id: string;
    rule_id: string;
    rule_version: string;
    scope_key: string;
    window_start: string;
    window_end: string;
    metrics: Record<string, unknown>;
    result: string;
  }> = [];
  investigations: Array<{
    id: string;
    project_id: string;
    incident_id: string;
    attempt: number;
    state: string;
    stage: string | null;
    config_hash: string;
    input_window: { start: string; end: string };
    pinned_revisions: string[];
    model_id: string | null;
    prompt_version: string | null;
    provider_mode: string;
    langfuse_trace_id: string | null;
    token_usage: Record<string, unknown> | null;
    latency_ms: number | null;
    error_message: string | null;
    created_by: string | null;
    started_at: string | null;
    finished_at: string | null;
    created_at: string;
  }> = [];
  evidence: Array<{
    id: string;
    project_id: string;
    investigation_id: string;
    local_id: string;
    kind: string;
    source_ref: string;
    source_revision: string | null;
    excerpt: string;
    content_hash: string;
    created_at: string;
  }> = [];
  findings: Array<{
    id: string;
    project_id: string;
    investigation_id: string;
    structured_output: Record<string, unknown>;
    validation_status: string;
    validation_issues: unknown[];
    created_at: string;
  }> = [];
  reviews: Array<{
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
  }> = [];
  outbox: Array<{
    id: string;
    event_type: string;
    project_id: string | null;
    correlation_id: string | null;
    payload: Record<string, unknown>;
    state: string;
    created_at: string;
  }> = [];
  auditEvents: Array<{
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
  }> = [];
  idempotencyKeys: Array<{
    key: string;
    project_id: string | null;
    actor_id: string | null;
    route: string;
    request_hash: string;
    response_status: number;
    response_body: unknown;
    expires_at: string;
  }> = [];

  private tick = 0;
  private nextIso(): string {
    this.tick += 1000;
    return new Date(Date.UTC(2026, 5, 1, 12, 0, 0) + this.tick).toISOString();
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = {
      query: <R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]) =>
        this.query<R>(text, params),
    } as unknown as PoolClient;
    return fn(client);
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    const res = this.exec(sql, params);
    return {
      rows: res.rows as T[],
      rowCount: res.rowCount ?? res.rows.length,
      command: 'SELECT',
      oid: 0,
      fields: [],
    };
  }

  private exec(sql: string, params: unknown[]): { rows: unknown[]; rowCount?: number } {
    if (sql.startsWith('SELECT i.project_id, p.workspace_id, m.role FROM platform.incidents')) {
      const [incidentId, userId] = params as [string, string];
      const inc = this.incidents.find((i) => i.id === incidentId);
      if (!inc) return { rows: [] };
      const proj = this.projects.find((p) => p.id === inc.project_id);
      if (!proj) return { rows: [] };
      const mem = this.memberships.find(
        (m) => m.workspace_id === proj.workspace_id && m.user_id === userId,
      );
      return mem ? { rows: [{ project_id: proj.id, workspace_id: proj.workspace_id, role: mem.role }] } : { rows: [] };
    }

    if (sql.startsWith('SELECT inv.project_id, p.workspace_id, m.role FROM platform.investigations')) {
      const [invId, userId] = params as [string, string];
      const inv = this.investigations.find((i) => i.id === invId);
      if (!inv) return { rows: [] };
      const proj = this.projects.find((p) => p.id === inv.project_id);
      if (!proj) return { rows: [] };
      const mem = this.memberships.find(
        (m) => m.workspace_id === proj.workspace_id && m.user_id === userId,
      );
      return mem ? { rows: [{ project_id: proj.id, workspace_id: proj.workspace_id, role: mem.role }] } : { rows: [] };
    }

    if (sql.startsWith('SELECT id, state, opened_at, last_seen_at FROM platform.incidents')) {
      const [id, projectId] = params as [string, string];
      return { rows: this.incidents.filter((i) => i.id === id && i.project_id === projectId).slice(0, 1) };
    }

    if (sql.startsWith('SELECT id, project_id, fingerprint, title, state, severity, origin, affected_services, occurrence_count, version, opened_at, last_seen_at, resolved_at FROM platform.incidents WHERE id = $1 AND project_id = $2')) {
      const [id, projectId] = params as [string, string];
      return { rows: this.incidents.filter((i) => i.id === id && i.project_id === projectId).slice(0, 1) };
    }

    if (sql.startsWith('SELECT active_revision_id FROM platform.knowledge_sources')) {
      const [projectId] = params as [string];
      return {
        rows: this.knowledgeSources
          .filter((k) => k.project_id === projectId && k.status === 'active' && k.active_revision_id)
          .map((k) => ({ active_revision_id: k.active_revision_id })),
      };
    }

    if (sql.startsWith('SELECT request_hash, response_status, response_body, expires_at FROM platform.idempotency_keys')) {
      const [key, route] = params as [string, string];
      return {
        rows: this.idempotencyKeys.filter((k) => k.key === key && k.route === route).slice(0, 1),
      };
    }

    if (sql.startsWith('INSERT INTO platform.idempotency_keys')) {
      const [key, projectId, actorId, route, requestHash, status, bodyJson, expiresAt] = params as [
        string,
        string,
        string,
        string,
        string,
        number,
        string,
        string,
      ];
      this.idempotencyKeys.push({
        key,
        project_id: projectId,
        actor_id: actorId,
        route,
        request_hash: requestHash,
        response_status: status,
        response_body: JSON.parse(bodyJson),
        expires_at: expiresAt,
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("SELECT id, state FROM platform.investigations WHERE incident_id = $1 AND project_id = $2 AND state IN ('QUEUED', 'RUNNING')")) {
      const [incidentId, projectId] = params as [string, string];
      return {
        rows: this.investigations
          .filter((i) => i.incident_id === incidentId && i.project_id === projectId && (i.state === 'QUEUED' || i.state === 'RUNNING'))
          .slice(0, 1),
      };
    }

    if (sql.startsWith('SELECT COALESCE(MAX(attempt), 0) + 1 AS next_attempt FROM platform.investigations')) {
      const [incidentId] = params as [string];
      const max = this.investigations
        .filter((i) => i.incident_id === incidentId)
        .reduce((m, i) => Math.max(m, i.attempt), 0);
      return { rows: [{ next_attempt: max + 1 }] };
    }

    if (sql.startsWith('INSERT INTO platform.investigations')) {
      const [id, projectId, incidentId, attempt, configHash, inputWinJson, pinnedJson, providerMode, createdBy] =
        params as [string, string, string, number, string, string, string, string, string];
      const row = {
        id,
        project_id: projectId,
        incident_id: incidentId,
        attempt: Number(attempt),
        state: 'QUEUED',
        stage: 'queued',
        config_hash: configHash,
        input_window: JSON.parse(inputWinJson) as { start: string; end: string },
        pinned_revisions: JSON.parse(pinnedJson) as string[],
        model_id: null,
        prompt_version: null,
        provider_mode: providerMode,
        langfuse_trace_id: null,
        token_usage: null,
        latency_ms: null,
        error_message: null,
        created_by: createdBy,
        started_at: null,
        finished_at: null,
        created_at: this.nextIso(),
      };
      this.investigations.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE platform.incidents SET state = 'INVESTIGATING'")) {
      const [incidentId, projectId] = params as [string, string];
      const inc = this.incidents.find((i) => i.id === incidentId && i.project_id === projectId);
      if (inc) {
        inc.state = 'INVESTIGATING';
        inc.version += 1;
      }
      return { rows: [], rowCount: inc ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO platform.outbox')) {
      const [projectId, correlationId, payloadJson] = params as [string, string, string];
      const row = {
        id: randomUUID(),
        event_type: 'investigation.execute',
        project_id: projectId,
        correlation_id: correlationId,
        payload: JSON.parse(payloadJson) as Record<string, unknown>,
        state: 'pending',
        created_at: this.nextIso(),
      };
      this.outbox.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO platform.audit_events')) {
      const [workspaceId, projectId, actorId, actorType, action, resourceType, resourceId, metaJson] =
        params as [string | null, string | null, string | null, string, string, string, string | null, string];
      const row = {
        id: randomUUID(),
        workspace_id: workspaceId,
        project_id: projectId,
        actor_id: actorId,
        actor_type: actorType,
        action,
        resource_type: resourceType,
        resource_id: resourceId,
        metadata: JSON.parse(metaJson) as Record<string, unknown>,
        created_at: this.nextIso(),
      };
      this.auditEvents.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.includes('FROM platform.investigations WHERE incident_id = $1 AND project_id = $2 ORDER BY attempt DESC')) {
      const [incidentId, projectId] = params as [string, string];
      const rows = this.investigations
        .filter((i) => i.incident_id === incidentId && i.project_id === projectId)
        .sort((a, b) => b.attempt - a.attempt);
      return { rows };
    }

    if (sql.includes('FROM platform.investigations WHERE id = $1 AND project_id = $2 LIMIT 1')) {
      const [id, projectId] = params as [string, string];
      return { rows: this.investigations.filter((i) => i.id === id && i.project_id === projectId).slice(0, 1) };
    }

    if (sql.includes('FROM platform.investigations WHERE id = $1 LIMIT 1')) {
      const [id] = params as [string];
      return { rows: this.investigations.filter((i) => i.id === id).slice(0, 1) };
    }

    if (sql.includes('FROM platform.investigations WHERE id = $1 AND incident_id = $2 AND project_id = $3')) {
      const [id, incidentId, projectId] = params as [string, string, string];
      return {
        rows: this.investigations
          .filter((i) => i.id === id && i.incident_id === incidentId && i.project_id === projectId)
          .slice(0, 1),
      };
    }

    if (sql.startsWith('SELECT id FROM platform.investigations WHERE incident_id = $1 AND project_id = $2 ORDER BY attempt DESC')) {
      const [incidentId, projectId] = params as [string, string];
      const rows = this.investigations
        .filter((i) => i.incident_id === incidentId && i.project_id === projectId)
        .sort((a, b) => b.attempt - a.attempt)
        .slice(0, 1);
      return { rows };
    }

    if (sql.startsWith("UPDATE platform.investigations SET state = 'CANCELLED'")) {
      const [id, projectId, reason] = params as [string, string, string];
      const inv = this.investigations.find((i) => i.id === id && i.project_id === projectId);
      if (!inv) return { rows: [], rowCount: 0 };
      inv.state = 'CANCELLED';
      inv.stage = 'cancelled';
      inv.error_message = reason;
      inv.finished_at = this.nextIso();
      return { rows: [inv], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE platform.incidents SET state = 'INVESTIGATION_FAILED'")) {
      const [incidentId, projectId] = params as [string, string];
      const inc = this.incidents.find(
        (i) => i.id === incidentId && i.project_id === projectId && i.state === 'INVESTIGATING',
      );
      if (inc) {
        inc.state = 'INVESTIGATION_FAILED';
        inc.version += 1;
      }
      return { rows: [], rowCount: inc ? 1 : 0 };
    }

    if (sql.includes('FROM platform.findings WHERE investigation_id = $1 AND project_id = $2')) {
      const [invId, projectId] = params as [string, string];
      return {
        rows: this.findings.filter((f) => f.investigation_id === invId && f.project_id === projectId).slice(0, 1),
      };
    }

    if (sql.includes('FROM platform.evidence WHERE investigation_id = $1 AND project_id = $2 AND (id::text = $3 OR local_id = $3)')) {
      const [invId, projectId, evId] = params as [string, string, string];
      return {
        rows: this.evidence
          .filter(
            (e) =>
              e.investigation_id === invId &&
              e.project_id === projectId &&
              (e.id === evId || e.local_id === evId),
          )
          .slice(0, 1),
      };
    }

    if (sql.includes('FROM platform.evidence WHERE investigation_id = $1 AND project_id = $2')) {
      const [invId, projectId] = params as [string, string];
      return {
        rows: this.evidence
          .filter((e) => e.investigation_id === invId && e.project_id === projectId)
          .sort((a, b) => a.local_id.localeCompare(b.local_id)),
      };
    }

    if (sql.startsWith('SELECT id, version FROM platform.incidents')) {
      const [id, projectId] = params as [string, string];
      return {
        rows: this.incidents
          .filter((i) => i.id === id && i.project_id === projectId)
          .map((i) => ({ id: i.id, version: i.version })),
      };
    }

    if (sql.startsWith('INSERT INTO platform.reviews')) {
      const [projectId, incidentId, investigationId, actorId, decision, revisedSummary, reason, version] =
        params as [string, string, string | null, string, string, string | null, string, number];
      const row = {
        id: randomUUID(),
        project_id: projectId,
        incident_id: incidentId,
        investigation_id: investigationId,
        actor_id: actorId,
        decision,
        revised_summary: revisedSummary,
        reason,
        incident_version: version,
        created_at: this.nextIso(),
      };
      this.reviews.push(row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.includes('FROM platform.reviews WHERE incident_id = $1 AND project_id = $2')) {
      const [incidentId, projectId] = params as [string, string];
      return {
        rows: this.reviews.filter((r) => r.incident_id === incidentId && r.project_id === projectId),
      };
    }

    if (sql.includes('FROM platform.alerts a JOIN platform.incident_alerts ia')) {
      const [incidentId, projectId] = params as [string, string];
      const linkedIds = new Set(
        this.incidentAlerts
          .filter((ia) => ia.incident_id === incidentId && ia.project_id === projectId)
          .map((ia) => ia.alert_id),
      );
      return { rows: this.alerts.filter((a) => linkedIds.has(a.id) && a.project_id === projectId) };
    }

    if (sql.includes('FROM platform.telemetry_events WHERE project_id = $1')) {
      const projectId = String(params[0]);
      return { rows: this.telemetryEvents.filter((t) => t.project_id === projectId) };
    }

    if (sql.includes('FROM platform.detector_windows WHERE project_id = $1')) {
      const projectId = String(params[0]);
      return { rows: this.detectorWindows.filter((w) => w.project_id === projectId) };
    }

    if (sql.includes('FROM platform.chunks c')) {
      const projectId = String(params[0]);
      if (sql.includes('plainto_tsquery')) {
        const query = String(params[1]).toLowerCase();
        const terms = query.split(/\s+/).filter(Boolean);
        const rows = this.chunks
          .filter((c) => {
            if (c.project_id !== projectId) return false;
            const hay = `${c.heading ?? ''} ${c.symbol ?? ''} ${c.text}`.toLowerCase();
            return terms.some((t) => hay.includes(t));
          })
          .map((c) => ({ ...c, score: 0.9 }));
        return { rows };
      }
      return { rows: this.chunks.filter((c) => c.project_id === projectId) };
    }

    if (sql.includes('FROM platform.audit_events WHERE project_id = $1 AND resource_id = $2')) {
      const [projectId, resourceId] = params as [string, string];
      return {
        rows: this.auditEvents.filter((a) => a.project_id === projectId && a.resource_id === resourceId),
      };
    }

    return { rows: [] };
  }
}

describe('Investigations, Internal Context, Reviews, Follow-up & Reports API', () => {
  let app: INestApplication;
  let db: MockInvestigationDb;

  const accessSecret = 'change-me-local-jwt-access-secret-min-32-chars';
  const internalSecret = 'test-internal-jwt-secret-32-chars-min';

  const wsA = randomUUID();
  const wsB = randomUUID();
  const projA = randomUUID();
  const projB = randomUUID();
  const leadA = randomUUID();
  const engineerA = randomUUID();
  const userB = randomUUID();
  const incA = randomUUID();
  const incResolved = randomUUID();
  const revA = randomUUID();
  const srcA = randomUUID();

  function signUserToken(userId: string, email: string): string {
    return jwt.sign({ sub: userId, email, type: 'access' }, accessSecret, {
      algorithm: 'HS256',
      expiresIn: 900,
    });
  }

  function signInternalToken(overrides: Record<string, unknown> = {}): string {
    return jwt.sign(
      {
        sub: 'ai-engine',
        iss: 'ai-engine',
        aud: 'platform-api',
        role: 'internal_service',
        scope: 'investigations:context:read knowledge:search',
        ...overrides,
      },
      internalSecret,
      { algorithm: 'HS256', expiresIn: 120 },
    );
  }

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = accessSecret;
    process.env.INTERNAL_SERVICE_JWT_SECRET = internalSecret;
    process.env.AI_PROVIDER = 'fixture';

    db = new MockInvestigationDb();
    const moduleRef = await Test.createTestingModule({
      imports: [
        DatabaseModule,
        AuditModule,
        AuthModule,
        IncidentsModule,
        InvestigationsModule,
        InternalModule,
        ReportsModule,
      ],
    })
      .overrideProvider(DatabaseService)
      .useValue(db)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new ApiErrorFilter());
    await app.init();

    db.workspaces.push({ id: wsA, name: 'WS A' }, { id: wsB, name: 'WS B' });
    db.projects.push(
      { id: projA, workspace_id: wsA, name: 'Proj A', slug: 'proj-a', environment: 'simulation' },
      { id: projB, workspace_id: wsB, name: 'Proj B', slug: 'proj-b', environment: 'simulation' },
    );
    db.users.push(
      { id: leadA, email: 'lead@a.test', password_hash: 'x', status: 'active' },
      { id: engineerA, email: 'eng@a.test', password_hash: 'x', status: 'active' },
      { id: userB, email: 'lead@b.test', password_hash: 'x', status: 'active' },
    );
    db.memberships.push(
      { id: randomUUID(), user_id: leadA, workspace_id: wsA, role: 'incident_lead', capabilities: [] },
      { id: randomUUID(), user_id: engineerA, workspace_id: wsA, role: 'engineer', capabilities: [] },
      { id: randomUUID(), user_id: userB, workspace_id: wsB, role: 'admin', capabilities: [] },
    );
    db.knowledgeSources.push({
      id: srcA,
      project_id: projA,
      status: 'active',
      active_revision_id: revA,
      created_at: new Date().toISOString(),
    });
    db.chunks.push({
      id: randomUUID(),
      project_id: projA,
      source_id: srcA,
      revision_id: revA,
      service_slug: 'payment',
      source_type: 'runbook',
      path: 'runbooks/payment-503.md',
      line_start: 1,
      line_end: 20,
      symbol: null,
      heading: 'Payment 503 Triage',
      text_hash: 'hash_payment_chunk',
      text: 'When payment gateway returns 503 unavailable, inspect mock provider fault injection.',
      created_at: new Date().toISOString(),
    });
    db.incidents.push(
      {
        id: incA,
        project_id: projA,
        fingerprint: 'fp-payment-503',
        title: 'Payment service returning 503',
        state: 'OPEN',
        severity: 'high',
        origin: 'detector',
        affected_services: ['payment'],
        occurrence_count: 3,
        version: 1,
        opened_at: '2026-06-01T11:50:00.000Z',
        last_seen_at: '2026-06-01T12:00:00.000Z',
        resolved_at: null,
        created_by: null,
      },
      {
        id: incResolved,
        project_id: projA,
        fingerprint: 'fp-resolved',
        title: 'Already resolved incident',
        state: 'RESOLVED',
        severity: 'low',
        origin: 'manual',
        affected_services: ['order'],
        occurrence_count: 1,
        version: 2,
        opened_at: '2026-06-01T10:00:00.000Z',
        last_seen_at: '2026-06-01T10:05:00.000Z',
        resolved_at: '2026-06-01T10:15:00.000Z',
        created_by: leadA,
      },
    );
    db.telemetryEvents.push({
      id: randomUUID(),
      project_id: projA,
      event_id: 'evt_pay_503_1',
      service_slug: 'payment',
      environment: 'simulation',
      event_time: '2026-06-01T11:55:00.000Z',
      severity: 'ERROR',
      message: 'Payment gateway returned HTTP 503 Service Unavailable',
      trace_id: 'trace-123',
      span_id: 'span-1',
      request_id: 'req-1',
      attributes: { http_status: 503 },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('triggers investigation with 202, enforces Idempotency-Key and active-run policy, and rejects terminal incidents', async () => {
    const token = signUserToken(engineerA, 'eng@a.test');
    const idemKey = 'idem-inv-001';

    const res1 = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/investigations`)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', idemKey)
      .send({
        input_window: {
          start: '2026-06-01T11:45:00.000Z',
          end: '2026-06-01T12:05:00.000Z',
        },
      })
      .expect(202);

    expect(res1.body.state).toBe('QUEUED');
    expect(res1.body.attempt).toBe(1);
    expect(res1.body.pinned_revisions).toEqual([revA]);
    expect(db.outbox.some((o) => o.event_type === 'investigation.execute')).toBe(true);

    // Idempotent replay returns same 202 body
    const resReplay = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/investigations`)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', idemKey)
      .send({
        input_window: {
          start: '2026-06-01T11:45:00.000Z',
          end: '2026-06-01T12:05:00.000Z',
        },
      })
      .expect(202);
    expect(resReplay.body.id).toBe(res1.body.id);

    // Idempotency conflict on different payload
    await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/investigations`)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', idemKey)
      .send({
        input_window: {
          start: '2026-06-01T11:00:00.000Z',
          end: '2026-06-01T12:05:00.000Z',
        },
      })
      .expect(409);

    // Active-run policy rejects second concurrent run
    const activeConflict = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/investigations`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(409);
    expect(activeConflict.body.code).toBe('ACTIVE_INVESTIGATION_EXISTS');

    // Terminal incident cannot be investigated
    await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incResolved}/investigations`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(422);
  });

  it('lists, gets, and cooperatively cancels an active investigation', async () => {
    const token = signUserToken(engineerA, 'eng@a.test');

    const listRes = await request(app.getHttpServer())
      .get(`/api/v1/incidents/${incA}/investigations`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(listRes.body.items).toHaveLength(1);
    const invId = listRes.body.items[0].id as string;

    const cancelRes = await request(app.getHttpServer())
      .post(`/api/v1/investigations/${invId}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Operator requested re-run' })
      .expect(200);
    expect(cancelRes.body.state).toBe('CANCELLED');
    expect(cancelRes.body.error_message).toBe('Operator requested re-run');

    // Re-triggering after cancellation succeeds with attempt 2
    const retryRes = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/investigations`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(202);
    expect(retryRes.body.attempt).toBe(2);
  });

  it('protects internal context and chunk search endpoints with HS256 JWT', async () => {
    const invId = db.investigations[0]!.id;

    // Missing auth -> 401
    await request(app.getHttpServer())
      .get(`/internal/v1/investigations/${invId}/context`)
      .expect(401);

    // Wrong audience -> 403
    const badAud = signInternalToken({ aud: 'wrong-service' });
    await request(app.getHttpServer())
      .get(`/internal/v1/investigations/${invId}/context`)
      .set('Authorization', `Bearer ${badAud}`)
      .expect(403);

    // Valid internal JWT -> 200 with strictly scoped context
    const validJwt = signInternalToken();
    const ctxRes = await request(app.getHttpServer())
      .get(`/internal/v1/investigations/${invId}/context`)
      .set('Authorization', `Bearer ${validJwt}`)
      .expect(200);
    expect(ctxRes.body.investigation.project_id).toBe(projA);
    expect(ctxRes.body.telemetry_events).toHaveLength(1);
    expect(ctxRes.body.evidence_candidates.length).toBeGreaterThanOrEqual(1);

    const searchRes = await request(app.getHttpServer())
      .get(`/internal/v1/projects/${projA}/chunks/search?q=payment+503`)
      .set('Authorization', `Bearer ${validJwt}`)
      .expect(200);
    expect(searchRes.body.items).toHaveLength(1);
    expect(searchRes.body.items[0].project_id).toBe(projA);
  });

  it('enforces lead-only reviews, preserves AI findings, serves evidence, follow-up Q&A, reports, and cross-tenant 403', async () => {
    const invId = db.investigations[1]!.id;
    const evId = randomUUID();
    const contentHash = createHash('sha256').update('payment 503').digest('hex').slice(0, 16);

    db.evidence.push({
      id: evId,
      project_id: projA,
      investigation_id: invId,
      local_id: 'E1',
      kind: 'log_event',
      source_ref: 'evt_pay_503_1',
      source_revision: revA,
      excerpt: 'Payment gateway returned HTTP 503 Service Unavailable',
      content_hash: contentHash,
      created_at: new Date().toISOString(),
    });
    const originalStructuredOutput = {
      schema_version: 1,
      incident_id: incA,
      run_id: invId,
      status: 'review_required',
      observations: [{ statement: 'Payment returned 503 [E1]', evidence_ids: ['E1'] }],
      hypotheses: [
        {
          rank: 1,
          cause_category: 'dependency_failure',
          affected_service: 'payment',
          summary: 'Mock payment provider is unavailable (503).',
          supporting_evidence: ['E1'],
          contradicting_evidence: [],
          confidence: 'high',
          limitations: 'Fixture mode',
          verification_steps: ['Check payment provider fault toggle'],
        },
      ],
      recommended_actions: [{ action: 'Verify payment provider status', requires_review: true }],
      limitations: ['Fixture mode'],
      model: { id: 'fixture-v1', prompt_version: 'v1', provider_mode: 'fixture', langfuse_trace_id: null },
    };
    db.findings.push({
      id: randomUUID(),
      project_id: projA,
      investigation_id: invId,
      structured_output: originalStructuredOutput,
      validation_status: 'valid',
      validation_issues: [],
      created_at: new Date().toISOString(),
    });

    const engToken = signUserToken(engineerA, 'eng@a.test');
    const leadToken = signUserToken(leadA, 'lead@a.test');
    const otherTenantToken = signUserToken(userB, 'lead@b.test');

    // Cross-tenant isolation -> 403
    await request(app.getHttpServer())
      .get(`/api/v1/investigations/${invId}`)
      .set('Authorization', `Bearer ${otherTenantToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/incidents/${incA}/report?format=json`)
      .set('Authorization', `Bearer ${otherTenantToken}`)
      .expect(403);

    // Evidence lookup by local_id and UUID
    const evRes = await request(app.getHttpServer())
      .get(`/api/v1/investigations/${invId}/evidence/E1`)
      .set('Authorization', `Bearer ${engToken}`)
      .expect(200);
    expect(evRes.body.id).toBe(evId);

    // Engineer cannot submit review -> 403
    const currentInc = db.incidents.find((i) => i.id === incA)!;
    await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/reviews`)
      .set('Authorization', `Bearer ${engToken}`)
      .send({
        decision: 'modify',
        reason: 'Trying as engineer',
        revised_summary: 'Override',
        expected_version: currentInc.version,
      })
      .expect(403);

    // Lead can submit review and original AI findings remain untouched
    const revRes = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/reviews`)
      .set('Authorization', `Bearer ${leadToken}`)
      .send({
        decision: 'modify',
        reason: 'Confirmed payment gateway fault',
        revised_summary: 'Human-edited summary: payment provider fault confirmed.',
        expected_version: currentInc.version,
      })
      .expect(201);
    expect(revRes.body.decision).toBe('modify');
    expect(db.findings[0]!.structured_output).toEqual(originalStructuredOutput);

    // Grounded follow-up Q&A cites E1 and never mutates findings
    const qaRes = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/follow-up`)
      .set('Authorization', `Bearer ${engToken}`)
      .send({ question: 'Why did payment return 503?' })
      .expect(201);
    expect(qaRes.body.grounded).toBe(true);
    expect(qaRes.body.citations[0].local_id).toBe('E1');
    expect(db.findings[0]!.structured_output).toEqual(originalStructuredOutput);

    // Unmatched follow-up abstains cleanly
    const qaAbstain = await request(app.getHttpServer())
      .post(`/api/v1/incidents/${incA}/follow-up`)
      .set('Authorization', `Bearer ${engToken}`)
      .send({ question: 'What is the zebra quantum flux?' })
      .expect(201);
    expect(qaAbstain.body.grounded).toBe(false);
    expect(qaAbstain.body.citations).toEqual([]);

    // JSON and Markdown report exports
    const jsonReport = await request(app.getHttpServer())
      .get(`/api/v1/incidents/${incA}/report?format=json`)
      .set('Authorization', `Bearer ${engToken}`)
      .expect(200);
    expect(jsonReport.body.hypotheses).toHaveLength(1);
    expect(jsonReport.body.citations).toHaveLength(1);
    expect(jsonReport.body.reviews).toHaveLength(1);
    expect(jsonReport.body.timeline.length).toBeGreaterThanOrEqual(2);
    expect(jsonReport.body.recovery_observations.total_recent_events).toBe(1);

    const mdReport = await request(app.getHttpServer())
      .get(`/api/v1/incidents/${incA}/report?format=markdown`)
      .set('Authorization', `Bearer ${engToken}`)
      .expect(200);
    expect(mdReport.headers['content-type']).toContain('text/markdown');
    expect(mdReport.text).toContain('# Incident Report: Payment service returning 503');
    expect(mdReport.text).toContain('## Timeline');
    expect(mdReport.text).toContain('## Hypotheses');
    expect(mdReport.text).toContain('## Citations');
    expect(mdReport.text).toContain('## Review Decisions');
    expect(mdReport.text).toContain('## Recovery Observations');
  });
});
