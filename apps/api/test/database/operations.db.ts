import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import type { DatabaseService } from '../../src/database/database.service';
import { at, createTenant, startApp, stopApp, type Tenant } from './support';

describe('reliability operations on PostgreSQL', () => {
  let app: NestExpressApplication;
  let db: DatabaseService;
  let a: Tenant;
  let b: Tenant;
  const as = (t: Tenant) => ({ Authorization: `Bearer ${t.userToken}` });
  const api = () => request(app.getHttpServer());

  async function review(decision: string, revised: string | null, minute: number) {
    await db.query(
      `INSERT INTO platform.reviews (project_id, incident_id, investigation_id, actor_id, decision, revised_summary, reason, incident_version, created_at) VALUES ($1,$2,$3,$4,$5,$6,'checked',1,$7)`,
      [a.project, a.incident, a.investigation, a.user, decision, revised, at(minute * 60)],
    );
  }

  beforeAll(async () => {
    ({ app, db } = await startApp());
    a = await createTenant(db, 'ops-a');
    b = await createTenant(db, 'ops-b');
    const recent = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    for (let i = 0; i < 20; i += 1) {
      await db.query(
        `INSERT INTO platform.telemetry_events (project_id, event_id, service_slug, environment, event_time, severity, message, span_id, attributes)
         VALUES ($1, $2, 'orders', 'test', $3, 'INFO', 'request', $2, $4::jsonb)`,
        [a.project, `req-${i}`, recent(60 + i), JSON.stringify({ status_code: i < 2 ? 503 : 200, duration_ms: i < 5 ? 900 : 50, path: '/orders' })],
      );
    }
    await db.query(
      `INSERT INTO platform.findings (project_id, investigation_id, validation_status, structured_output) VALUES ($1, $2, 'valid', $3::jsonb)`,
      [a.project, a.investigation, JSON.stringify({
        hypotheses: [
          { rank: 1, state: 'leading', cause_category: 'dependency_outage', affected_service: 'billing', summary: 'Billing refused connections', supporting_evidence: ['E1'] },
          { rank: 2, state: 'rejected', cause_category: 'pool_contention', affected_service: 'orders', summary: 'Pool exhausted', supporting_evidence: [] },
        ],
        recommended_actions: [],
      })],
    );
  });

  afterAll(() => stopApp(app, db, [a, b]));

  it('measures objectives from requests and never invents a value without traffic', async () => {
    const url = `/api/v1/projects/${a.project}/slos`;
    for (const body of [
      { service_slug: 'orders', name: 'orders up', indicator: 'availability', objective: 0.99 },
      { service_slug: 'orders', name: 'orders fast', indicator: 'latency', objective: 0.9, latency_threshold_ms: 500 },
      { service_slug: 'idle', name: 'idle up', indicator: 'availability', objective: 0.99 },
    ]) await api().post(url).set(as(a)).send(body).expect(201);
    const { items } = (await api().get(`${url}/report`).set(as(a)).expect(200)).body;
    const by = Object.fromEntries(items.map((i: { slo: { name: string } }) => [i.slo.name, i]));
    expect(by['orders up']).toMatchObject({ good: 18, total: 20, sli: 0.9 });
    expect(by['orders up'].burn_rate['1h']).toBeCloseTo(10, 3);
    expect(by['orders fast']).toMatchObject({ good: 15, total: 20 });
    expect(by['idle up']).toMatchObject({ total: 0, sli: null, alert: 'no_data' });
    await api().get(`/api/v1/projects/${a.project}/reliability?range=24h`).set(as(a)).expect(200);
    await api().get(`${url}/report`).set(as(b)).expect((r) => expect([403, 404]).toContain(r.status));
  });

  it('counts requests of a service that reports only through spans, and never counts one twice', async () => {
    const span = (service: string, id: string, operation: string, kind: string, status: string, code: number | null) => db.query(
      `INSERT INTO platform.trace_spans (project_id, trace_id, span_id, service_slug, environment, operation, kind, start_time, duration_ms, status, http_status)
       VALUES ($1, 't', $2, $3, 'test', $4, $5, now() - interval '2 minutes', 40, $6, $7)`,
      [b.project, id, service, operation, kind, status, code],
    );
    for (let i = 0; i < 8; i += 1) await span('ledger', `s${i}`, 'POST /entries', 'server', i < 2 ? 'error' : 'ok', i === 0 ? 503 : null);
    await span('ledger', 'probe', 'GET /health', 'server', 'ok', 200);
    await span('ledger', 'call', 'POST /elsewhere', 'client', 'error', null);
    await span('shop', 'both', 'GET /shop', 'server', 'ok', 200);
    await db.query(
      `INSERT INTO platform.telemetry_events (project_id, event_id, service_slug, environment, event_time, severity, message, span_id, attributes)
       VALUES ($1, 'log-both', 'shop', 'test', now() - interval '2 minutes', 'INFO', 'request', 'both', '{"status_code": 200, "duration_ms": 40}')`,
      [b.project],
    );
    const { availability_per_service: services } = (await api().get(`/api/v1/projects/${b.project}/reliability?range=24h`).set(as(b)).expect(200)).body;
    expect(services).toEqual([
      expect.objectContaining({ service_slug: 'ledger', good: 6, total: 8 }),
      expect.objectContaining({ service_slug: 'shop', good: 1, total: 1 }),
    ]);
  });

  it('stores only what a reviewer decided, and keeps the superseded revision', async () => {
    const url = `/api/v1/incidents/${a.incident}/memory`;
    await api().post(url).set(as(a)).send({}).expect(409);
    await review('accept', null, 1);
    expect((await api().post(url).set(as(a)).send({ resolution: 'Restarted billing' }).expect(201)).body).toMatchObject({ trust: 'validated', cause_category: 'dependency_outage', origin_service: 'billing', revision: 1 });
    await review('modify', 'A release removed the billing route', 2);
    expect((await api().post(url).set(as(a)).send({}).expect(201)).body).toMatchObject({ trust: 'validated', cause_category: 'unknown', revision: 2 });
    expect((await api().post(url).set(as(a)).send({ cause_category: 'defective_deployment' }).expect(201)).body).toMatchObject({ cause_category: 'defective_deployment', revision: 3 });
    const list = (await api().get(`/api/v1/projects/${a.project}/memory`).set(as(a)).expect(200)).body.items;
    expect(list.map((m: { trust: string }) => m.trust)).toEqual(['validated', 'superseded', 'superseded']);
    await api().post(url).set(as(b)).send({}).expect((r) => expect([403, 404]).toContain(r.status));
  });

  it('drafts a postmortem from recorded facts and withdraws an approval that was later rejected', async () => {
    const url = `/api/v1/incidents/${a.incident}/postmortems`;
    const first = (await api().post(url).set(as(a)).expect(201)).body;
    expect(first.body.root_cause).toMatchObject({ basis: 'reviewed', text: 'A release removed the billing route' });
    expect(first.body.contributing_factors).toEqual([]);
    await review('reject', null, 3);
    const second = (await api().post(url).set(as(a)).expect(201)).body;
    expect(second).toMatchObject({ version: 2, body: { root_cause: { basis: 'undetermined', text: null } } });
    const markdown = await api().get(`${url}/2/export?format=markdown`).set(as(a)).expect(200);
    expect(markdown.text).toContain('Orders failing');
    await api().get(url).set(as(b)).expect((r) => expect([403, 404]).toContain(r.status));
  });

  it('accepts only allowlisted webhook hosts', async () => {
    const url = `/api/v1/projects/${a.project}/notification-channels`;
    await api().post(url).set(as(a)).send({ name: 'local', url: 'http://127.0.0.1:9999/hook', min_severity: 'low' }).expect(201);
    for (const target of ['https://example.com/hook', 'http://169.254.169.254/latest', 'file:///etc/passwd', 'http://127.0.0.1.example.com/']) {
      await api().post(url).set(as(a)).send({ name: target.slice(0, 30), url: target }).expect(400);
    }
    await api().get(`/api/v1/projects/${a.project}/notification-deliveries`).set(as(a)).expect(200);
  });

  it('reports a recovery only once the detector has seen it', async () => {
    const report = async () => (await api().get(`/api/v1/incidents/${a.incident}/report?format=json`).set(as(a)).expect(200)).body;
    expect((await report()).recovery_observations.notes).toContain('The detector has not observed a recovery.');
    await db.query(
      `INSERT INTO platform.audit_events (project_id, actor_type, action, resource_type, resource_id, metadata)
       VALUES ($1, 'system', 'incident.recovery_observed', 'incident', $2, '{"consecutive_healthy_windows": 2}')`,
      [a.project, a.incident],
    );
    const after = await report();
    expect(after.recovery_observations.notes).toContain('Recovery observed by the detector after 2 healthy windows in a row.');
    expect(after.timeline.map((e: { event_type: string }) => e.event_type)).toContain('incident.recovery_observed');
  });

  it('lets only a workspace admin create a project, and only in that workspace', async () => {
    const body = { name: 'Shop', slug: 'shop', environment: 'test' };
    const made = (await api().post('/api/v1/projects').set(as(a)).send(body).expect(201)).body;
    expect(made).toMatchObject({ workspace_id: a.workspace, slug: 'shop', role: 'admin' });
    await api().post(`/api/v1/projects/${made.id}/services`).set(as(a)).send({ slug: 'web', display_name: 'Web', environment: 'test' }).expect(201);
    await api().get(`/api/v1/projects/${made.id}/services`).set(as(b)).expect((r) => expect([403, 404]).toContain(r.status));
    await api().post('/api/v1/projects').set(as(a)).send(body).expect(409);
    await api().post('/api/v1/projects').set(as(b)).send({ ...body, workspace_id: a.workspace }).expect(403);
    for (const bad of [{ slug: 'Not Valid' }, { environment: 'production' }, { name: ' ' }, { workspace_id: 'x' }]) {
      await api().post('/api/v1/projects').set(as(a)).send({ ...body, slug: 'other', ...bad }).expect(400);
    }
    await db.query(`UPDATE platform.memberships SET role = 'engineer' WHERE user_id = $1`, [b.user]);
    await api().post('/api/v1/projects').set(as(b)).send(body).expect(403);
    await api().post('/api/v1/projects').send(body).expect(401);
  });
});
