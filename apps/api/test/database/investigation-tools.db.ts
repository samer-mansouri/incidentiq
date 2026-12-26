/** Runs against a real, migrated PostgreSQL (DATABASE_URL_PLATFORM); every row lives in two throwaway projects. */
import { randomBytes, randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { ApiErrorFilter } from '../../src/common/api-error.filter';
import { loadConfig } from '../../src/config/env';
import { DatabaseService } from '../../src/database/database.service';
import { hashKey } from '../../src/infrastructure/source-key.guard';

const SECRET = 'database-suite-internal-secret-0123456789';
const T0 = Date.parse('2026-01-15T12:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const hex = (bytes: number) => randomBytes(bytes).toString('hex');

let app: NestExpressApplication;
let db: DatabaseService;

interface Tenant {
  workspace: string; project: string; user: string; userToken: string; incident: string; investigation: string; ingestKey: string;
}

async function createTenant(name: string): Promise<Tenant> {
  const [workspace, project, user, incident, investigation, alert] = Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
  const ingestKey = `iqk_${hex(16)}`;
  const email = `${name}-${user}@example.com`;
  await db.query(`INSERT INTO platform.workspaces (id, name) VALUES ($1, $2)`, [workspace, name]);
  await db.query(`INSERT INTO platform.users (id, email, password_hash) VALUES ($1, $2, 'unused')`, [user, email]);
  await db.query(`INSERT INTO platform.memberships (user_id, workspace_id, role) VALUES ($1, $2, 'admin')`, [user, workspace]);
  await db.query(`INSERT INTO platform.projects (id, workspace_id, name, slug, environment) VALUES ($1, $2, $3, $3, 'test')`, [project, workspace, name]);
  await db.query(`INSERT INTO platform.services (project_id, slug, display_name, environment, dependencies) VALUES ($1, 'orders', 'Orders', 'test', '{billing}')`, [project]);
  await db.query(`INSERT INTO platform.ingestion_keys (project_id, name, key_prefix, key_hash) VALUES ($1, 'k', 'iqk_', $2)`, [project, hashKey(ingestKey)]);
  await db.query(`INSERT INTO platform.incidents (id, project_id, fingerprint, title, state, severity, origin) VALUES ($1, $2, $3, 'Orders failing', 'OPEN', 'high', 'detector')`, [incident, project, incident]);
  await db.query(`INSERT INTO platform.alerts (id, project_id, alert_key, fingerprint, severity, summary, evidence) VALUES ($1, $2, $3, 'f', 'high', 's', $4::jsonb)`, [alert, project, alert, JSON.stringify({ window_start: at(0) })]);
  await db.query(`INSERT INTO platform.incident_alerts (project_id, incident_id, alert_id) VALUES ($1, $2, $3)`, [project, incident, alert]);
  await db.query(
    `INSERT INTO platform.investigations (id, project_id, incident_id, attempt, state, config_hash, input_window) VALUES ($1, $2, $3, 1, 'RUNNING', 'h', $4::jsonb)`,
    [investigation, project, incident, JSON.stringify({ start: at(-300), end: at(60) })],
  );
  const userToken = jwt.sign({ sub: user, email, type: 'access' }, loadConfig().jwtAccessSecret, { algorithm: 'HS256', expiresIn: 900 });
  return { workspace, project, user, userToken, incident, investigation, ingestKey };
}

const toolToken = (t: Tenant, claims: Record<string, unknown> = {}, secret = SECRET) =>
  jwt.sign(
    { sub: 'ai-engine', iss: 'incidentiq-ai-engine', aud: 'platform-api', scope: 'investigation:tools', project_id: t.project, session_id: t.investigation, ...claims },
    secret,
    { algorithm: 'HS256', expiresIn: 60 },
  );

const call = (t: Tenant, tool: string, args: Record<string, unknown> = {}, token = toolToken(t)) =>
  request(app.getHttpServer()).post(`/internal/v1/sessions/investigation/${t.investigation}/tools/${tool}`).set('Authorization', `Bearer ${token}`).send({ args, stage: 'evidence' });

const span = (over: Record<string, unknown>) => ({
  trace_id: hex(16), span_id: hex(8), service: 'orders', environment: 'test', operation: 'POST /orders', kind: 'server', start_time: at(5), duration_ms: 20, status: 'ok', ...over,
});

const infraEvent = (over: Record<string, unknown>) => ({
  schema_version: 1, event_key: 'restart-1', source_type: 'docker', environment: 'test', event_time: at(4), observed_time: at(4), severity: 'error',
  category: 'lifecycle', operation: 'die', service: 'billing', container: 'billing-1', message: 'Container exited with code 137', ...over,
});

async function addSource(t: Tenant, type: string) {
  const res = await request(app.getHttpServer()).post(`/api/v1/projects/${t.project}/event-sources`).set('Authorization', `Bearer ${t.userToken}`)
    .send({ name: `${type}-${hex(3)}`, source_type: type, source_instance: 'lab', environment: 'test' }).expect(201);
  return res.body as { id: string; key: string };
}

const post = (path: string, key: string, body: unknown) =>
  request(app.getHttpServer()).post(`/api/v1/infrastructure/${path}`).set('X-Source-Key', key).send(body as object);

describe('investigation data plane on PostgreSQL', () => {
  let a: Tenant;
  let b: Tenant;
  const failing = hex(16);

  beforeAll(async () => {
    process.env.INTERNAL_SERVICE_JWT_SECRET = SECRET;
    delete process.env.PROMETHEUS_URL;
    const ref = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = ref.createNestApplication<NestExpressApplication>();
    app.useBodyParser('json', { limit: '2mb' });
    app.useGlobalFilters(new ApiErrorFilter());
    await app.init();
    db = app.get(DatabaseService);
    a = await createTenant('tenant-a');
    b = await createTenant('tenant-b');

    const root = hex(8);
    const client = hex(8);
    const spans = [
      span({ trace_id: failing, span_id: root, status: 'error', http_status: 502, duration_ms: 90 }),
      span({ trace_id: failing, span_id: client, parent_span_id: root, kind: 'client', operation: 'POST billing', peer_service: 'billing', peer_kind: 'service', status: 'error', duration_ms: 80 }),
      span({ trace_id: failing, span_id: hex(8), parent_span_id: client, service: 'billing', operation: 'POST /charge?card=1', status: 'error', http_status: 503, duration_ms: 70 }),
      span({ kind: 'client', operation: 'SELECT', peer_service: 'orders-db', peer_kind: 'database' }),
      ...Array.from({ length: 6 }, () => span({ start_time: at(-100) })),
    ];
    const res = await request(app.getHttpServer()).post('/api/v1/telemetry/spans').set('X-Ingestion-Key', a.ingestKey).send({ schema_version: 1, spans }).expect(202);
    expect(res.body).toEqual({ accepted_count: 10, deduplicated_count: 0 });
    const again = await request(app.getHttpServer()).post('/api/v1/telemetry/spans').set('X-Ingestion-Key', a.ingestKey).send({ schema_version: 1, spans }).expect(202);
    expect(again.body.deduplicated_count).toBe(10);

    for (const [i, message] of ['charge 1001 refused', 'charge 1002 refused', 'cache lookup skipped'].entries()) {
      await db.query(
        `INSERT INTO platform.telemetry_events (project_id, event_id, service_slug, environment, event_time, severity, message, trace_id, attributes)
         VALUES ($1, $2, 'orders', 'test', $3, $4, $5, $6, $7::jsonb)`,
        [a.project, `evt-${i}`, at(6 + i), i < 2 ? 'ERROR' : 'WARN', message, failing, JSON.stringify(i < 2 ? { error_code: 'UPSTREAM_REFUSED', dependency: 'billing', duration_ms: 'n/a' } : { cache_status: 'unavailable' })],
      );
    }
    await db.query(
      `INSERT INTO platform.telemetry_events (project_id, event_id, service_slug, environment, event_time, severity, message) VALUES ($1, 'late', 'orders', 'test', $2, 'ERROR', 'outside the window')`,
      [a.project, at(4000)],
    );
  });

  afterAll(async () => {
    for (const t of [a, b]) {
      if (!t) continue;
      await db.query(`DELETE FROM platform.incidents WHERE project_id = $1`, [t.project]);
      await db.query(`DELETE FROM platform.audit_events WHERE project_id = $1`, [t.project]).catch(() => undefined);
      await db.query(`DELETE FROM platform.event_sources WHERE project_id = $1`, [t.project]);
      await db.query(`DELETE FROM platform.workspaces WHERE id = $1`, [t.workspace]).catch(() => undefined);
    }
    await app?.close();
  });

  it('refuses tokens that miss a claim, are signed elsewhere, or name another session or project', async () => {
    for (const claims of [{ scope: undefined }, { project_id: undefined }, { session_id: undefined }, { session_id: b.investigation }, { scope: '*' }]) {
      await call(a, 'search_logs', {}, toolToken(a, claims)).expect(403);
    }
    await call(a, 'search_logs', {}, toolToken(a, { aud: 'ai-engine' })).expect(401);
    await call(a, 'search_logs', {}, toolToken(a, { iss: 'someone' })).expect(401);
    await call(a, 'search_logs', {}, toolToken(a, {}, 'another-secret-another-secret-0000')).expect(401);
    await call(a, 'search_logs', {}, a.userToken).expect(401);
    // Signed correctly for this session, but claiming another tenant's project.
    await call(a, 'search_logs', {}, toolToken(a, { project_id: b.project })).expect(404);
  });

  it('groups repeated log lines and keeps the rare one', async () => {
    const res = await call(a, 'search_logs').expect(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0].data).toMatchObject({ count: 2, dependency: 'billing', error_code: 'UPSTREAM_REFUSED' });
    expect(res.body.items[1].data.cache_status).toBe('unavailable');
    const match = await call(a, 'search_logs', { contains: 'refused payment gateway timeout' }).expect(200);
    expect(match.body.items).toHaveLength(1);
  });

  it('keeps every requested time range inside the investigation window', async () => {
    const res = await call(a, 'search_logs', { from: '2020-01-01T00:00:00Z', to: '2030-01-01T00:00:00Z', contains: 'outside' }).expect(200);
    expect(res.body.status).toBe('empty');
    expect((await call(a, 'get_log_event', { event_id: 'late' }).expect(200)).body.items).toHaveLength(0);
  });

  it('refuses unknown tools and unknown or malformed arguments', async () => {
    await call(a, 'run_sql', { sql: 'select 1' }).expect(404);
    await call(a, 'constructor').expect(404);
    await call(a, 'search_logs', { project_id: b.project }).expect(400);
    await call(a, 'get_trace', { trace_id: "x' OR '1'='1" }).expect(400);
    await call(a, 'query_metric_range', { metric: 'up{job=~".+"}' }).expect(400);
  });

  it('builds dependencies from parent links and marks declared ones', async () => {
    const res = await call(a, 'get_service_dependencies').expect(200);
    const edges = Object.fromEntries(res.body.items.map((i: { source_ref: string; data: object }) => [i.source_ref, i.data]));
    expect(edges['edge:orders>billing']).toMatchObject({ basis: 'trace', calls: 1, errors: 1 });
    expect(edges['edge:orders>orders-db']).toMatchObject({ to_kind: 'database', calls: 1 });
    const other = await call(b, 'get_service_dependencies').expect(200);
    expect(other.body.items[0].data).toMatchObject({ basis: 'declared', calls: 0 });
  });

  it('returns a trace as a tree and never one of another project', async () => {
    const res = await call(a, 'get_trace', { trace_id: failing }).expect(200);
    expect(res.body.items[0].service).toBe('billing');
    expect(res.body.items[0].excerpt).toContain('    billing server POST /charge ');
    expect((await call(b, 'get_trace', { trace_id: failing }).expect(200)).body.status).toBe('empty');
    await request(app.getHttpServer()).get(`/api/v1/projects/${a.project}/traces/${failing}/spans`).set('Authorization', `Bearer ${b.userToken}`).expect((r) => expect([403, 404]).toContain(r.status));
  });

  it('compares services before and during the incident', async () => {
    const res = await call(a, 'get_service_metrics', { service: 'orders' }).expect(200);
    expect(res.body.items[0].data).toMatchObject({ during: { requests: 1, errors: 1 }, before: { requests: 6, errors: 0 } });
    const affected = await call(a, 'get_affected_services').expect(200);
    expect(affected.body.items.map((i: { service: string }) => i.service).sort()).toEqual(['billing', 'orders']);
  });

  it('separates "no collector" from "nothing happened"', async () => {
    const blind = await call(a, 'get_container_events').expect(200);
    expect(blind.body.status).toBe('unavailable');
    expect((await call(a, 'query_metric_range', { metric: 'db_connections' }).expect(200)).body.status).toBe('unavailable');
    const source = await addSource(a, 'docker');
    await db.query(`UPDATE platform.event_sources SET created_at = $2, last_heartbeat_at = $2 WHERE id = $1`, [source.id, at(-600)]);
    expect((await call(a, 'get_container_events').expect(200)).body.status).toBe('empty');
  });

  it('counts repeated events once, redacts them, and ties them to the source', async () => {
    const source = await addSource(a, 'docker');
    const batch = { schema_version: 1, events: [infraEvent({ message: 'exit password=hunter2', attributes: { api_key: 'abc', exit_code: 137 } }), infraEvent({ event_time: at(9) })] };
    expect((await post('events', source.key, batch).expect(202)).body).toMatchObject({ accepted: 2, inserted: 1 });
    expect((await post('events', source.key, batch).expect(202)).body).toMatchObject({ inserted: 0 });
    await post('events', source.key, { schema_version: 1, events: [infraEvent({ source_type: 'kubernetes' })] }).expect(403);
    await post('events', source.key, { schema_version: 1, events: [infraEvent({ surprise: true })] }).expect(400);
    const res = await call(a, 'get_container_events', { service: 'billing' }).expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].data.occurrences).toBe(2);
    expect(JSON.stringify(res.body)).not.toMatch(/hunter2|abc/);
    expect((await call(b, 'get_container_events').expect(200)).body.items).toHaveLength(0);
    // The same failure a day earlier is a separate event and stays outside this incident.
    expect((await post('events', source.key, { schema_version: 1, events: [infraEvent({ event_time: at(-86_000 * 2) })] }).expect(202)).body.inserted).toBe(1);
    expect((await call(a, 'get_container_events', { service: 'billing' }).expect(200)).body.items).toHaveLength(1);
    const inspected = await call(a, 'inspect_evidence', { source_ref: res.body.items[0].source_ref }).expect(200);
    expect(inspected.body.items).toHaveLength(1);
  });

  it('accepts a rotated key for a grace period and nothing after revocation', async () => {
    const source = await addSource(a, 'nginx');
    const auth = { Authorization: `Bearer ${a.userToken}` };
    const path = `/api/v1/projects/${a.project}/event-sources/${source.id}`;
    const rotated = (await request(app.getHttpServer()).post(`${path}/rotate`).set(auth).expect(201)).body;
    await post('heartbeat', source.key, { queue_depth: 1 }).expect(202);
    await post('heartbeat', rotated.key, { queue_depth: 1 }).expect(202);
    await request(app.getHttpServer()).delete(path).set({ Authorization: `Bearer ${b.userToken}` }).expect((r) => expect([403, 404]).toContain(r.status));
    await request(app.getHttpServer()).delete(path).set(auth).expect(200);
    await post('heartbeat', rotated.key, {}).expect(401);
    await post('heartbeat', source.key, {}).expect(401);
    const list = (await request(app.getHttpServer()).get(`/api/v1/projects/${a.project}/event-sources`).set(auth).expect(200)).body;
    expect(list.items.find((s: { id: string }) => s.id === source.id).state).toBe('revoked');
    expect(JSON.stringify(list)).not.toContain('key_hash');
  });

  it('keeps configuration secrets out of deployment history', async () => {
    const source = await addSource(a, 'deployment');
    await post('deployments', source.key, {
      schema_version: 1, external_key: 'd1', service: 'billing', environment: 'test', kind: 'deploy', revision: 'r2', previous_revision: 'r1', status: 'succeeded', started_at: at(-60),
      config_changes: [{ key: 'DB_PASSWORD', before: 'old-value', after: 'new-value' }, { key: 'POOL_SIZE', before: '20', after: '2' }],
    }).expect(202);
    const res = await call(a, 'get_recent_deployments', { service: 'billing' }).expect(200);
    expect(res.body.items[0].excerpt).toContain('POOL_SIZE: 20 -> 2');
    expect(JSON.stringify(res.body)).not.toMatch(/old-value|new-value/);
    expect((await call(a, 'find_related_configuration_changes').expect(200)).body.items).toHaveLength(1);
    expect((await call(a, 'inspect_deployment_revision', { service: 'billing', revision: 'r2' }).expect(200)).body.items.length).toBeGreaterThan(0);
    const events = await request(app.getHttpServer()).get(`/api/v1/projects/${a.project}/infrastructure/events?limit=1&q=100%25`).set('Authorization', `Bearer ${a.userToken}`).expect(200);
    expect(events.body.items).toHaveLength(0);
  });

  it('answers every tool with a valid, bounded result', async () => {
    const samples: Record<string, Record<string, unknown>> = {
      get_log_event: { event_id: 'evt-0' }, get_trace: { trace_id: failing }, query_metric_range: { metric: 'db_up' }, query_infrastructure_metrics: { metric: 'container_cpu_cores' },
      get_container_metrics: { service: 'billing' }, inspect_deployment_revision: { service: 'billing', revision: 'r2' }, search_source_code: { query: 'charge' },
      search_runbooks: { query: 'billing refused' }, search_configuration_history: { query: 'pool' }, inspect_code_revision: { service: 'billing', query: 'charge' },
      find_similar_incidents: { symptoms: 'billing refused' }, inspect_evidence: { source_ref: 'evt-0' },
    };
    const res = await request(app.getHttpServer()).get(`/internal/v1/sessions/investigation/${b.investigation}/tools`).set('Authorization', `Bearer ${toolToken(b)}`).expect(200);
    const names = (res.body.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toHaveLength(31);
    for (const name of names) {
      const r = await call(b, name, samples[name] ?? {});
      expect([name, r.status]).toEqual([name, 200]);
    }
  });

  it('records each call itself, stops at the budget and closes with the investigation', async () => {
    const { rows } = await db.query(`SELECT seq, kind, status, name FROM platform.investigation_steps WHERE investigation_id = $1 ORDER BY seq`, [b.investigation]);
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
    expect(rows.every((r) => r.kind === 'tool')).toBe(true);
    const steps = (body: unknown) =>
      request(app.getHttpServer()).post(`/internal/v1/sessions/investigation/${b.investigation}/steps`).set('Authorization', `Bearer ${toolToken(b)}`).send(body as object);
    await steps({ steps: [{ kind: 'tool', status: 'ok', name: 'forged' }] }).expect(400);
    await steps({ steps: [{ kind: 'stage', status: 'ok', stage: 'planning', summary: 'token=abc123 planned' }] }).expect(200);
    const live = await db.query(`SELECT i.stage, s.summary FROM platform.investigations i JOIN platform.investigation_steps s ON s.investigation_id = i.id AND s.kind = 'stage' WHERE i.id = $1`, [b.investigation]);
    expect(live.rows[0]).toMatchObject({ stage: 'planning' });
    expect(live.rows[0]!.summary).not.toContain('abc123');

    let last = 200;
    for (let i = 0; i < 45 && last === 200; i += 1) last = (await call(b, 'get_affected_services')).status;
    expect(last).toBe(429);
    await db.query(`UPDATE platform.investigations SET state = 'SUCCEEDED' WHERE id = $1`, [a.investigation]);
    await call(a, 'search_logs').expect(409);
  });
});
