import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';
import { AuditModule } from '../src/audit/audit.module';
import { AuthModule } from '../src/auth/auth.module';
import { ApiErrorFilter } from '../src/common/api-error.filter';
import { validateCursorPage } from '../src/common/contracts';
import { loadConfig } from '../src/config/env';
import { DatabaseModule } from '../src/database/database.module';
import { DatabaseService } from '../src/database/database.service';
import { TelemetryModule } from '../src/telemetry/telemetry.module';
import { REDACTED } from '../src/telemetry/redact';

interface StoredTelemetryEvent {
  id: string;
  project_id: string;
  batch_id: string;
  event_id: string;
  service_id: string | null;
  service_slug: string;
  environment: string;
  service_version: string | null;
  event_time: string;
  observed_time: string;
  severity: string;
  message: string;
  trace_id: string | null;
  span_id: string | null;
  request_id: string | null;
  attributes: Record<string, unknown>;
  created_at: string;
}

class TelemetryInMemoryDb {
  users: Array<{ id: string; email: string; status: string }> = [];
  projects: Array<{ id: string; workspace_id: string }> = [];
  memberships: Array<{ user_id: string; workspace_id: string; role: string }> =
    [];
  services: Array<{
    id: string;
    project_id: string;
    slug: string;
    environment: string;
  }> = [];
  ingestionKeys: Array<{
    id: string;
    project_id: string;
    key_hash: string;
    scopes: string[];
    expires_at: string | null;
    revoked_at: string | null;
  }> = [];
  ingestionBatches: Array<{
    id: string;
    project_id: string;
    status: string;
    accepted_count: number;
    rejected_count: number;
    source: string;
  }> = [];
  telemetryEvents: StoredTelemetryEvent[] = [];
  quarantinedEvents: Array<{
    id: string;
    project_id: string;
    batch_id: string;
    reason: string;
    redacted_payload: unknown;
  }> = [];
  outbox: Array<{
    id: string;
    event_type: string;
    project_id: string;
    correlation_id: string;
    payload: unknown;
  }> = [];
  auditEvents: Array<Record<string, unknown>> = [];
  committedTransactions = 0;

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: T[] }> {
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (norm.includes('FROM platform.users') && norm.includes('WHERE id = $1')) {
      const user = this.users.find((u) => u.id === params[0]);
      return { rows: (user ? [user] : []) as T[] };
    }

    if (norm.includes("settings->>'read_only'")) return { rows: [], rowCount: 0 } as never;
    if (
      norm.includes('FROM platform.projects p') &&
      norm.includes('JOIN platform.memberships m')
    ) {
      const [projectId, userId] = params as [string, string];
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
        ] as T[],
      };
    }

    if (norm.includes('FROM platform.ingestion_keys WHERE key_hash = $1')) {
      const keyHash = params[0] as string;
      const key = this.ingestionKeys.find((k) => k.key_hash === keyHash);
      return { rows: (key ? [key] : []) as T[] };
    }

    if (norm.startsWith('INSERT INTO platform.ingestion_batches')) {
      const batch = {
        id: randomUUID(),
        project_id: params[0] as string,
        status: 'accepted',
        accepted_count: 0,
        rejected_count: 0,
        source: 'canonical_api',
      };
      this.ingestionBatches.push(batch);
      return { rows: [{ id: batch.id }] as T[] };
    }

    if (norm.startsWith('UPDATE platform.ingestion_batches')) {
      const [status, acceptedCount, rejectedCount, batchId] = params as [
        string,
        number,
        number,
        string,
      ];
      const batch = this.ingestionBatches.find((b) => b.id === batchId);
      if (batch) {
        batch.status = status;
        batch.accepted_count = acceptedCount;
        batch.rejected_count = rejectedCount;
      }
      return { rows: [] };
    }

    if (norm.includes('FROM platform.services WHERE project_id = $1')) {
      const [projectId, slug, env] = params as [string, string, string];
      const svc = this.services.find(
        (s) =>
          s.project_id === projectId && s.slug === slug && s.environment === env,
      );
      return { rows: (svc ? [{ id: svc.id }] : []) as T[] };
    }

    if (norm.startsWith('INSERT INTO platform.telemetry_events')) {
      const [
        projectId,
        batchId,
        eventId,
        serviceId,
        serviceSlug,
        environment,
        serviceVersion,
        eventTime,
        observedTime,
        severity,
        message,
        traceId,
        spanId,
        requestId,
        attrsJson,
      ] = params as [
        string,
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string,
        string,
        string,
        string,
        string | null,
        string | null,
        string | null,
        string,
      ];

      const exists = this.telemetryEvents.some(
        (e) => e.project_id === projectId && e.event_id === eventId,
      );
      if (exists) {
        return { rows: [] };
      }

      const row: StoredTelemetryEvent = {
        id: randomUUID(),
        project_id: projectId,
        batch_id: batchId,
        event_id: eventId,
        service_id: serviceId,
        service_slug: serviceSlug,
        environment,
        service_version: serviceVersion,
        event_time: new Date(eventTime).toISOString(),
        observed_time: new Date(observedTime).toISOString(),
        severity,
        message,
        trace_id: traceId,
        span_id: spanId,
        request_id: requestId,
        attributes: JSON.parse(attrsJson) as Record<string, unknown>,
        created_at: new Date().toISOString(),
      };
      this.telemetryEvents.push(row);
      return { rows: [{ event_id: row.event_id }] as T[] };
    }

    if (norm.startsWith('INSERT INTO platform.quarantined_events')) {
      const [projectId, batchId, reason, payloadJson] = params as [
        string,
        string,
        string,
        string,
      ];
      this.quarantinedEvents.push({
        id: randomUUID(),
        project_id: projectId,
        batch_id: batchId,
        reason,
        redacted_payload: JSON.parse(payloadJson),
      });
      return { rows: [] };
    }

    if (norm.startsWith('INSERT INTO platform.outbox')) {
      const [eventType, projectId, correlationId, payloadJson] = params as [
        string,
        string,
        string,
        string,
      ];
      this.outbox.push({
        id: randomUUID(),
        event_type: eventType,
        project_id: projectId,
        correlation_id: correlationId,
        payload: JSON.parse(payloadJson),
      });
      return { rows: [] };
    }

    if (norm.startsWith('INSERT INTO platform.audit_events')) {
      this.auditEvents.push({ params });
      return { rows: [] };
    }

    if (
      norm.includes('FROM platform.telemetry_events') &&
      norm.includes('ORDER BY event_time ASC, event_id ASC')
    ) {
      const [projectId, traceId] = params as [string, string];
      const rows = this.telemetryEvents
        .filter((e) => e.project_id === projectId && e.trace_id === traceId)
        .sort((a, b) => {
          const cmp = a.event_time.localeCompare(b.event_time);
          return cmp !== 0 ? cmp : a.event_id.localeCompare(b.event_id);
        });
      return { rows: rows as T[] };
    }

    if (
      norm.includes('FROM platform.telemetry_events') &&
      norm.includes('ORDER BY event_time DESC, event_id DESC')
    ) {
      const projectId = params[0] as string;
      let rows = this.telemetryEvents.filter((e) => e.project_id === projectId);

      // Parse positional clauses dynamically from SQL
      const wherePart = norm.split('WHERE ')[1]?.split(' ORDER BY')[0] ?? '';
      const conditions = wherePart.split(' AND ');
      for (const cond of conditions) {
        const match = cond.match(/\$(\d+)/);
        if (!match) continue;
        const idx = Number(match[1]) - 1;
        const val = params[idx];
        if (cond.startsWith('environment =')) {
          rows = rows.filter((r) => r.environment === val);
        } else if (cond.startsWith('service_slug =')) {
          rows = rows.filter((r) => r.service_slug === val);
        } else if (cond.startsWith('severity = ANY')) {
          const allowed = val as string[];
          rows = rows.filter((r) => allowed.includes(r.severity));
        } else if (cond.startsWith('event_time >=')) {
          const ts = new Date(val as string).getTime();
          rows = rows.filter((r) => new Date(r.event_time).getTime() >= ts);
        } else if (cond.startsWith('event_time <=')) {
          const ts = new Date(val as string).getTime();
          rows = rows.filter((r) => new Date(r.event_time).getTime() <= ts);
        } else if (cond.startsWith('trace_id =')) {
          rows = rows.filter((r) => r.trace_id === val);
        } else if (cond.includes('plainto_tsquery')) {
          const terms = String(val)
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
          rows = rows.filter((r) =>
            terms.every((t) => r.message.toLowerCase().includes(t)),
          );
        } else if (cond.startsWith('(event_time, event_id) <')) {
          const cursorTs = new Date(params[idx] as string).getTime();
          const cursorId = params[idx + 1] as string;
          rows = rows.filter((r) => {
            const t = new Date(r.event_time).getTime();
            if (t < cursorTs) return true;
            if (t > cursorTs) return false;
            return r.event_id < cursorId;
          });
        }
      }

      rows.sort((a, b) => {
        const cmp = b.event_time.localeCompare(a.event_time);
        return cmp !== 0 ? cmp : b.event_id.localeCompare(a.event_id);
      });

      const limit = params[params.length - 1] as number;
      return { rows: rows.slice(0, limit) as T[] };
    }

    throw new Error(`Unhandled SQL in TelemetryInMemoryDb: ${norm}`);
  }

  async withTransaction<T>(fn: (client: unknown) => Promise<T>): Promise<T> {
    const result = await fn({
      query: (sql: string, params: unknown[]) => this.query(sql, params),
    });
    this.committedTransactions++;
    return result;
  }
}

describe('Telemetry Ingestion & Correlation API', () => {
  let app: NestExpressApplication;
  let db: TelemetryInMemoryDb;

  const wsAId = randomUUID();
  const wsBId = randomUUID();
  const projAId = randomUUID();
  const projBId = randomUUID();
  const userAId = randomUUID();
  const userBId = randomUUID();

  const rawKeyA = 'iqk_valid_project_a_key_1234567890';
  const rawKeyB = 'iqk_valid_project_b_key_1234567890';
  const revokedKey = 'iqk_revoked_project_a_key_123456';
  const expiredKey = 'iqk_expired_project_a_key_123456';
  const noScopeKey = 'iqk_noscope_project_a_key_123456';

  let tokenA = '';
  let tokenB = '';

  const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

  beforeAll(async () => {
    db = new TelemetryInMemoryDb();

    db.users.push(
      { id: userAId, email: 'eng-a@example.com', status: 'active' },
      { id: userBId, email: 'eng-b@example.com', status: 'active' },
    );
    db.projects.push(
      { id: projAId, workspace_id: wsAId },
      { id: projBId, workspace_id: wsBId },
    );
    db.memberships.push(
      { user_id: userAId, workspace_id: wsAId, role: 'engineer' },
      { user_id: userBId, workspace_id: wsBId, role: 'engineer' },
    );
    db.services.push({
      id: randomUUID(),
      project_id: projAId,
      slug: 'payment',
      environment: 'simulation',
    });
    db.ingestionKeys.push(
      {
        id: randomUUID(),
        project_id: projAId,
        key_hash: sha256(rawKeyA),
        scopes: ['telemetry:write'],
        expires_at: null,
        revoked_at: null,
      },
      {
        id: randomUUID(),
        project_id: projBId,
        key_hash: sha256(rawKeyB),
        scopes: ['telemetry:write'],
        expires_at: null,
        revoked_at: null,
      },
      {
        id: randomUUID(),
        project_id: projAId,
        key_hash: sha256(revokedKey),
        scopes: ['telemetry:write'],
        expires_at: null,
        revoked_at: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        project_id: projAId,
        key_hash: sha256(expiredKey),
        scopes: ['telemetry:write'],
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        revoked_at: null,
      },
      {
        id: randomUUID(),
        project_id: projAId,
        key_hash: sha256(noScopeKey),
        scopes: ['telemetry:read'],
        expires_at: null,
        revoked_at: null,
      },
    );

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, AuditModule, AuthModule, TelemetryModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(db)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.useBodyParser('json', { limit: '2mb' });
    app.useGlobalFilters(new ApiErrorFilter());
    await app.init();

    const { jwtAccessSecret } = loadConfig();
    tokenA = jwt.sign(
      { sub: userAId, email: 'eng-a@example.com', type: 'access' },
      jwtAccessSecret,
      { algorithm: 'HS256', expiresIn: 900 },
    );
    tokenB = jwt.sign(
      { sub: userBId, email: 'eng-b@example.com', type: 'access' },
      jwtAccessSecret,
      { algorithm: 'HS256', expiresIn: 900 },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects missing, invalid, revoked, expired, and unscoped ingestion keys', async () => {
    const payload = {
      schema_version: 1,
      events: [
        {
          schema_version: 1,
          event_id: 'evt_unauth',
          event_time: '2026-12-18T14:32:08.157Z',
          observed_time: '2026-12-18T14:32:08.210Z',
          service: 'payment',
          environment: 'simulation',
          severity: 'ERROR',
          message: 'fail',
        },
      ],
    };

    await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .send(payload)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', 'iqk_unknown')
      .send(payload)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', revokedKey)
      .send(payload)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', expiredKey)
      .send(payload)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', noScopeKey)
      .send(payload)
      .expect(403);
  });

  it('enforces 500 events and 1 MiB batch limits', async () => {
    const baseEvent = {
      schema_version: 1,
      event_id: 'evt_limit',
      event_time: '2026-12-18T14:32:08.157Z',
      observed_time: '2026-12-18T14:32:08.210Z',
      service: 'payment',
      environment: 'simulation',
      severity: 'INFO',
      message: 'ok',
    };

    const tooMany = {
      schema_version: 1,
      events: Array.from({ length: 501 }, (_, i) => ({
        ...baseEvent,
        event_id: `evt_many_${i}`,
      })),
    };

    const res501 = await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', rawKeyA)
      .send(tooMany)
      .expect(400);
    expect(res501.body.code).toBe('BATCH_LIMIT_EXCEEDED');

    const tooBig = {
      schema_version: 1,
      events: Array.from({ length: 300 }, (_, i) => ({
        ...baseEvent,
        event_id: `evt_big_${i}`,
        message: 'a'.repeat(4000),
      })),
    };

    const resBig = await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', rawKeyA)
      .send(tooBig)
      .expect(413);
    expect(resBig.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('ingests valid events, redacts secrets, quarantines invalid items, emits outbox, and deduplicates event_id', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const txBefore = db.committedTransactions;

    const batch = {
      schema_version: 1,
      events: [
        {
          schema_version: 1,
          event_id: 'evt_001',
          event_time: '2026-12-18T14:32:08.157Z',
          observed_time: '2026-12-18T14:32:08.210Z',
          service: 'payment',
          environment: 'simulation',
          severity: 'ERROR',
          message: 'Upstream failed for user@example.com Bearer mySecretJwt123',
          trace_id: traceId,
          span_id: '00f067aa0ba902b7',
          attributes: {
            http_status: 503,
            api_key: 'should-be-redacted',
          },
        },
        {
          schema_version: 1,
          event_id: 'evt_002',
          event_time: '2026-12-18T14:32:09.000Z',
          observed_time: '2026-12-18T14:32:09.050Z',
          service: 'order',
          environment: 'simulation',
          severity: 'WARN',
          message: 'Retrying payment call',
          trace_id: traceId,
          span_id: '00f067aa0ba902b8',
        },
        {
          schema_version: 1,
          event_id: 'evt_bad_trace',
          event_time: '2026-12-18T14:32:10.000Z',
          observed_time: '2026-12-18T14:32:10.050Z',
          service: 'payment',
          environment: 'simulation',
          severity: 'ERROR',
          message: 'Bad trace with password=secretpass',
          trace_id: 'NOT_HEX_32',
        },
      ],
    };

    const res = await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('Authorization', `Bearer ${rawKeyA}`)
      .send(batch)
      .expect(202);

    expect(db.committedTransactions).toBe(txBefore + 1);
    expect(res.body.status).toBe('partial');
    expect(res.body.accepted_count).toBe(2);
    expect(res.body.rejected_count).toBe(1);
    expect(res.body.deduplicated_count).toBe(0);

    const stored1 = db.telemetryEvents.find((e) => e.event_id === 'evt_001');
    expect(stored1).toBeDefined();
    expect(stored1!.project_id).toBe(projAId);
    expect(stored1!.message).not.toContain('user@example.com');
    expect(stored1!.message).not.toContain('mySecretJwt123');
    expect(stored1!.message).toContain(REDACTED);
    expect(stored1!.attributes.api_key).toBe(REDACTED);

    expect(db.quarantinedEvents).toHaveLength(1);
    expect(
      JSON.stringify(db.quarantinedEvents[0]!.redacted_payload),
    ).not.toContain('secretpass');

    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]!.event_type).toBe('telemetry.normalize');
    expect(db.outbox[0]!.project_id).toBe(projAId);

    // Re-send evt_001 to verify idempotent deduplication
    const dupRes = await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', rawKeyA)
      .send({
        schema_version: 1,
        events: [batch.events[0]],
      })
      .expect(202);

    expect(dupRes.body.accepted_count).toBe(1);
    expect(dupRes.body.deduplicated_count).toBe(1);
    expect(db.telemetryEvents.filter((e) => e.project_id === projAId)).toHaveLength(
      2,
    );

    // Same event_id in Project B is isolated and inserted separately
    const projBRes = await request(app.getHttpServer())
      .post('/api/v1/telemetry/logs')
      .set('x-ingestion-key', rawKeyB)
      .send({
        schema_version: 1,
        events: [batch.events[0]],
      })
      .expect(202);
    expect(projBRes.body.deduplicated_count).toBe(0);
  });

  it('supports project-scoped log search with filters, FTS, cursor pagination, and trace correlation', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

    // Search with FTS + service + severity
    const searchRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/logs`)
      .query({
        environment: 'simulation',
        service: 'payment',
        severity: 'ERROR',
        q: 'Upstream',
        from: '2026-12-18T14:30:00Z',
        to: '2026-12-18T14:35:00Z',
      })
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    expect(validateCursorPage(searchRes.body)).toBe(true);
    expect(searchRes.body.items).toHaveLength(1);
    expect(searchRes.body.items[0].event_id).toBe('evt_001');
    expect(searchRes.body.has_more).toBe(false);

    // Cursor pagination (limit=1 across 2 events in Project A)
    const page1 = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/logs`)
      .query({ limit: 1 })
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.items[0].event_id).toBe('evt_002');
    expect(page1.body.has_more).toBe(true);
    expect(page1.body.next_cursor).toBeTruthy();

    const page2 = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/logs`)
      .query({ limit: 1, cursor: page1.body.next_cursor })
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].event_id).toBe('evt_001');
    expect(page2.body.has_more).toBe(false);

    // Trace correlation ordered by event_time ASC
    const traceRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/traces/${traceId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    expect(traceRes.body.trace_id).toBe(traceId);
    expect(traceRes.body.events).toHaveLength(2);
    expect(traceRes.body.events[0].event_id).toBe('evt_001');
    expect(traceRes.body.events[1].event_id).toBe('evt_002');
    expect(traceRes.body.services).toEqual(['payment', 'order']);

    // Cross-tenant isolation: User B cannot access Project A logs or traces
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/logs`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projAId}/traces/${traceId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(403);
  });
});
