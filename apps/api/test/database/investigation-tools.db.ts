/** Runs against a real, migrated PostgreSQL (DATABASE_URL_PLATFORM); every row lives in two throwaway projects. */
import type { NestExpressApplication } from '@nestjs/platform-express';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';
import type { DatabaseService } from '../../src/database/database.service';
import { TopologyService } from '../../src/topology/topology.service';
import { at, createTenant, hex, SECRET, startApp, stopApp, type Tenant } from './support';

let app: NestExpressApplication;
let db: DatabaseService;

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
    ({ app, db } = await startApp());
    a = await createTenant(db, 'tenant-a');
    b = await createTenant(db, 'tenant-b');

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

  afterAll(() => stopApp(app, db, [a, b]));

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
    expect(res.body.items[0].data).toMatchObject({ count: 2, last_seen: expect.any(String), dependency: 'billing', error_code: 'UPSTREAM_REFUSED' });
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

  it('builds the graph of a busy new project within seconds', async () => {
    const busy = await createTenant(db, 'tenant-busy');
    try {
      await db.query(
        `INSERT INTO platform.trace_spans (project_id, trace_id, span_id, parent_span_id, service_slug, environment, operation, kind, start_time, duration_ms, status)
         SELECT $1, md5('t' || n), left(md5(s || 'x' || n), 16), CASE WHEN s = 'a' THEN NULL ELSE left(md5('ax' || n), 16) END,
                CASE s WHEN 'a' THEN 'orders' ELSE 'billing' END, 'test', 'op', 'server', $2::timestamptz + n * interval '5 ms', 5, 'ok'
         FROM generate_series(1, 6000) n, (VALUES ('a'), ('b')) v(s)`,
        [busy.project, at(0)],
      );
      const started = Date.now();
      const graph = await app.get(TopologyService).build(busy.project, at(-60), at(120));
      expect(graph.edges.find((e) => e.from === 'orders' && e.to === 'billing')).toMatchObject({ calls: 6000, basis: 'trace' });
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      await db.query('DELETE FROM platform.trace_spans WHERE project_id = $1', [busy.project]);
    }
  }, 60_000);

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

  it('relates events to incidents only through stored links and only inside the project', async () => {
    const source = await addSource(a, 'kubernetes');
    const names = ['linked', 'read', 'unrelated'];
    await post('events', source.key, { schema_version: 1, events: names.map((key) => infraEvent({ event_key: key, source_type: 'kubernetes', operation: key, service: 'orders' })) }).expect(202);
    const { rows } = await db.query(`SELECT id, operation FROM platform.infra_events WHERE source_id = $1`, [source.id]);
    const id = (name: string) => rows.find((r) => r.operation === name)!.id as string;
    const link = (t: Tenant, ids: string[]) =>
      db.query(`UPDATE platform.alerts SET evidence = evidence || $2::jsonb WHERE project_id = $1`, [t.project, JSON.stringify({ rule_id: 'infrastructure_failure', infra_event_ids: ids })]);
    await link(a, [id('linked')]);
    // A foreign identifier in another tenant's record must not open this event to that tenant.
    await link(b, [id('linked')]);
    await db.query(`INSERT INTO platform.findings (project_id, investigation_id, structured_output, validation_status) VALUES ($1, $2, $3::jsonb, 'valid')`, [
      a.project,
      a.investigation,
      JSON.stringify({
        evidence_registry: [{ local_id: 'E1', source_ref: `infra:${id('linked')}` }, { local_id: 'E2', source_ref: `infra:${id('read')}` }],
        hypotheses: [{ rank: 1, state: 'leading', cause_category: 'infrastructure_failure', affected_service: 'orders', supporting_evidence: ['E1'], contradicting_evidence: [] }],
      }),
    ]);
    const get = (t: Tenant, path: string) => request(app.getHttpServer()).get(`/api/v1/${path}`).set('Authorization', `Bearer ${t.userToken}`);

    const list = (await get(a, `incidents/${a.incident}/infrastructure-events`).expect(200)).body;
    expect(list.alerts_without_events).toBe(0);
    expect(list.items.map((i: { event: { operation: string } }) => i.event.operation).sort()).toEqual(['linked', 'read']);
    const linked = list.items.find((i: { event: { operation: string } }) => i.event.operation === 'linked').links;
    expect(linked).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'alert' }),
      expect.objectContaining({ type: 'investigation', investigation_id: a.investigation, evidence_id: 'E1', use: 'supports', hypothesis: expect.objectContaining({ rank: 1 }) }),
    ]));
    const read = (await get(a, `projects/${a.project}/infrastructure/events/${id('read')}`).expect(200)).body;
    expect(read.incidents).toHaveLength(1);
    expect(read.incidents[0].links).toEqual([expect.objectContaining({ use: 'collected', hypothesis: null })]);
    expect((await get(a, `projects/${a.project}/infrastructure/events/${id('unrelated')}`).expect(200)).body.incidents).toEqual([]);

    await get(b, `incidents/${a.incident}/infrastructure-events`).expect(403);
    await get(b, `projects/${a.project}/infrastructure/events/${id('linked')}`).expect(403);
    await get(b, `projects/${b.project}/infrastructure/events/${id('linked')}`).expect(404);
    expect((await get(b, `incidents/${b.incident}/infrastructure-events`).expect(200)).body.items).toEqual([]);
    await request(app.getHttpServer()).get(`/api/v1/incidents/${a.incident}/infrastructure-events`).expect(401);
    await db.query(`UPDATE platform.alerts SET evidence = evidence - 'infra_event_ids' WHERE project_id = $1`, [a.project]);
    expect((await get(a, `incidents/${a.incident}/infrastructure-events`).expect(200)).body.alerts_without_events).toBe(1);
    await db.query(`DELETE FROM platform.findings WHERE investigation_id = $1`, [a.investigation]);
  });

  it('refuses every change to a project that holds recorded results', async () => {
    const auth = { Authorization: `Bearer ${a.userToken}` };
    await db.query(`UPDATE platform.projects SET settings = '{"read_only": true}' WHERE id = $1`, [a.project]);
    try {
      const refused = await request(app.getHttpServer()).post(`/api/v1/incidents/${a.incident}/investigations`).set(auth).send({}).expect(403);
      expect(refused.body.code ?? refused.body.error?.code).toBe('READ_ONLY_PROJECT');
      await request(app.getHttpServer()).post(`/api/v1/investigations/${a.investigation}/cancel`).set(auth).expect(403);
      await request(app.getHttpServer()).post(`/api/v1/incidents/${a.incident}/conversations`).set(auth).send({}).expect(403);
      await request(app.getHttpServer()).get(`/api/v1/incidents/${a.incident}`).set(auth).expect(200);
    } finally {
      await db.query(`UPDATE platform.projects SET settings = '{}' WHERE id = $1`, [a.project]);
    }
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
