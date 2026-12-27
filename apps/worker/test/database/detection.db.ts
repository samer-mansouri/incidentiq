import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { DetectionRepository, DetectionService } from '../../src/detection';

// Grouping, infrastructure events, silence and recovery depend on real joins, so they run on PostgreSQL.
const connectionString =
  process.env.DATABASE_URL_PLATFORM ??
  'postgresql://iq_platform:change-me-local-platform-only@127.0.0.1:5432/incidentiq';
const T0 = Date.parse('2026-01-15T12:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

let pool: Pool;
let repo: DetectionRepository;
let detection: DetectionService;
const workspace = randomUUID();

beforeAll(async () => {
  process.env.DATABASE_URL_PLATFORM = connectionString;
  process.env.AI_PROVIDER = 'fixture';
  pool = new Pool({ connectionString });
  repo = new DetectionRepository();
  detection = new DetectionService(repo);
  await pool.query(`INSERT INTO platform.workspaces (id, name) VALUES ($1, 'detection')`, [workspace]);
});

afterAll(async () => {
  await pool.query(`DELETE FROM platform.incidents WHERE project_id IN (SELECT id FROM platform.projects WHERE workspace_id = $1)`, [workspace]);
  await pool.query(`DELETE FROM platform.event_sources WHERE project_id IN (SELECT id FROM platform.projects WHERE workspace_id = $1)`, [workspace]);
  await pool.query(`DELETE FROM platform.workspaces WHERE id = $1`, [workspace]).catch(() => undefined);
  await repo.onModuleDestroy();
  await pool.end();
});

async function project(): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO platform.projects (id, workspace_id, name, slug, environment) VALUES ($1::uuid, $2, 'p', $1::text, 'test')`, [id, workspace]);
  return id;
}

async function logs(p: string, service: string, from: number, count: number, attributes: Record<string, unknown>, severity = 'INFO') {
  for (let i = 0; i < count; i++) {
    const trace = randomUUID().replaceAll('-', '');
    await pool.query(
      `INSERT INTO platform.telemetry_events (project_id, event_id, service_slug, environment, event_time, severity, message, trace_id, attributes)
       VALUES ($1, $2, $3, 'test', $4, $5, 'request', $6, $7::jsonb)`,
      [p, randomUUID(), service, at(from + (i * 28) / count), severity, trace, JSON.stringify({ request_id: trace, ...attributes })],
    );
  }
}

async function call(p: string, from: string, to: string, second: number, status: 'ok' | 'error', count = 5) {
  for (let i = 0; i < count; i++) {
    const trace = randomUUID().replaceAll('-', '');
    const insert = (span: string, parent: string | null, service: string) =>
      pool.query(
        `INSERT INTO platform.trace_spans (project_id, trace_id, span_id, parent_span_id, service_slug, environment, operation, start_time, duration_ms, status)
         VALUES ($1, $2, $3, $4, $5, 'test', 'op', $6, 10, $7)`,
        [p, trace, span, parent, service, at(second), status],
      );
    await insert('a'.repeat(16), null, from);
    await insert('b'.repeat(16), 'a'.repeat(16), to);
  }
}

const evaluate = (projectId: string, second: number) =>
  detection.evaluateWindowFromDb({ projectId, windowStartIso: at(second), nowMs: T0 + 3_600_000 });
const incidents = async (p: string) =>
  (
    await pool.query<{ id: string; affected_services: string[]; occurrence_count: number }>(
      `SELECT id, affected_services, occurrence_count FROM platform.incidents WHERE project_id = $1 ORDER BY opened_at`,
      [p],
    )
  ).rows;

describe('grouping', () => {
  it('puts alerts of connected failing services into one incident', async () => {
    const p = await project();
    for (const w of [0, 30]) {
      await logs(p, 'billing', w, 25, { status_code: 503 }, 'ERROR');
      await logs(p, 'orders', w, 25, { status_code: 502 }, 'ERROR');
      await call(p, 'orders', 'billing', w + 5, 'error');
    }
    await evaluate(p, 0);
    await evaluate(p, 30);
    const found = await incidents(p);
    expect(found).toHaveLength(1);
    expect(found[0]!.affected_services).toEqual(expect.arrayContaining(['billing', 'orders']));

    await evaluate(p, 30);
    expect((await incidents(p))[0]!.occurrence_count).toBe(found[0]!.occurrence_count);
  });

  it('keeps unrelated simultaneous failures apart', async () => {
    const p = await project();
    for (const w of [0, 30]) {
      await logs(p, 'billing', w, 25, { status_code: 503 }, 'ERROR');
      await logs(p, 'search', w, 25, { status_code: 500 }, 'ERROR');
      await call(p, 'orders', 'billing', w + 5, 'error');
      await call(p, 'orders', 'search', w + 5, 'ok');
    }
    await evaluate(p, 0);
    await evaluate(p, 30);
    expect(await incidents(p)).toHaveLength(2);
  });

  it('never joins an incident of another project', async () => {
    const [a, b] = [await project(), await project()];
    for (const p of [a, b]) for (const w of [0, 30]) await logs(p, 'billing', w, 25, { status_code: 503 }, 'ERROR');
    for (const p of [a, b]) for (const w of [0, 30]) await evaluate(p, w);
    expect(await incidents(a)).toHaveLength(1);
    expect(await incidents(b)).toHaveLength(1);
  });
});

describe('cache failures', () => {
  it('opens an incident even though a fallback answered every request', async () => {
    const p = await project();
    await logs(p, 'auth', 0, 25, { status_code: 200, cache_status: 'unavailable' }, 'WARN');
    await evaluate(p, 0);
    expect(await incidents(p)).toHaveLength(1);
  });
});

describe('infrastructure events', () => {
  async function event(p: string, severity: string, category: string) {
    const source = randomUUID();
    await pool.query(
      `INSERT INTO platform.event_sources (id, project_id, name, source_type, source_instance, environment, key_prefix, key_hash)
       VALUES ($1::uuid, $2, $1::text, 'kubernetes', 'lab', 'test', 'iqs_', $1::text)`,
      [source, p],
    );
    await pool.query(
      `INSERT INTO platform.infra_events (project_id, source_id, event_key, source_type, source_instance, environment, service_slug, event_time, observed_time, last_seen_at, severity, category, operation, message)
       VALUES ($1, $2, $3, 'kubernetes', 'lab', 'test', 'billing', $4, $4, $4, $5, $6, 'container_oom_killed', 'Container was killed')`,
      [p, source, randomUUID(), at(5), severity, category],
    );
  }

  it('opens one incident for a failure and none for routine events', async () => {
    const [failing, routine] = [await project(), await project()];
    await event(failing, 'error', 'resource');
    await event(routine, 'info', 'lifecycle');
    await evaluate(failing, 0);
    await evaluate(failing, 0);
    await evaluate(routine, 0);
    const found = await incidents(failing);
    expect(found).toHaveLength(1);
    expect(found[0]!.affected_services).toEqual(['billing']);
    expect(await incidents(routine)).toHaveLength(0);
    const linked = await pool.query(
      `SELECT a.evidence->'infra_event_ids' AS stored, (SELECT jsonb_agg(id::text) FROM platform.infra_events WHERE project_id = $1) AS events
       FROM platform.alerts a JOIN platform.incident_alerts ia ON ia.alert_id = a.id WHERE ia.incident_id = $2`,
      [failing, found[0]!.id],
    );
    expect(linked.rows).toEqual([{ stored: linked.rows[0].events, events: [expect.any(String)] }]);
  });

  it('records the strategy that an investigation really runs with', async () => {
    const p = await project();
    await event(p, 'error', 'resource');
    await evaluate(p, 0);
    const { rows } = await pool.query(`SELECT id, incident_id, strategy FROM platform.investigations WHERE project_id = $1`, [p]);
    expect(rows).toEqual([expect.objectContaining({ strategy: null })]);
    const read = async () => (await pool.query(`SELECT strategy FROM platform.investigations WHERE id = $1`, [rows[0].id])).rows[0].strategy;
    process.env.INVESTIGATION_STRATEGY = 'causal';
    try {
      await repo.markInvestigationRunning(rows[0].id, rows[0].incident_id);
      expect(await read()).toBe('causal');
      await repo.completeInvestigationSuccess({
        projectId: p,
        investigationId: rows[0].id,
        incidentId: rows[0].incident_id,
        latencyMs: 5,
        response: {
          status: 'insufficient_evidence',
          model: { id: 'fixture', prompt_version: 'v1', provider_mode: 'fixture' },
          execution: { strategy: 'agent_memory' },
          evidence_registry: [],
        },
      } as unknown as Parameters<DetectionRepository['completeInvestigationSuccess']>[0]);
      expect(await read()).toBe('agent_memory');
    } finally {
      delete process.env.INVESTIGATION_STRATEGY;
    }
  });
});

describe('cost of automatic investigations', () => {
  afterEach(() => {
    process.env.AI_PROVIDER = 'fixture';
    delete process.env.INVESTIGATION_DAILY_BUDGET_USD;
  });

  it('opens every incident but queues paid investigations only within the daily budget', async () => {
    process.env.AI_PROVIDER = 'openai';
    process.env.INVESTIGATION_DAILY_BUDGET_USD = '0.03';
    const p = await project();
    for (const w of [0, 30]) {
      await logs(p, 'billing', w, 25, { status_code: 503 }, 'ERROR');
      await logs(p, 'search', w, 25, { status_code: 503 }, 'ERROR');
      await evaluate(p, w);
    }
    expect(await incidents(p)).toHaveLength(2);
    const queued = await pool.query(`SELECT 1 FROM platform.investigations WHERE project_id = $1`, [p]);
    expect(queued.rows).toHaveLength(1);
  });
});

describe('silence and recovery', () => {
  const results = async (p: string, rule: string) =>
    (await pool.query<{ result: string }>(`SELECT result FROM platform.detector_windows WHERE project_id = $1 AND rule_id = $2`, [p, rule])).rows.map((r) => r.result);

  it('detects failures of an application that only reports them in spans, without counting logged requests twice', async () => {
    const p = await project();
    const span = (service: string, second: number, kind: string, status: string, http: number | null, peer: string | null) =>
      pool.query(
        `INSERT INTO platform.trace_spans (project_id, trace_id, span_id, service_slug, environment, operation, kind, start_time, duration_ms, status, http_status, peer_service)
         VALUES ($1, $2, $3, $4, 'test', 'op', $5, $6, 12, $7, $8, $9)`,
        [p, randomUUID().replaceAll('-', ''), randomUUID().replaceAll('-', '').slice(0, 16), service, kind, at(second), status, http, peer],
      );
    for (const w of [0, 30]) {
      for (let i = 0; i < 25; i++) {
        await span('ledger', w + i, 'server', 'error', 503, null);
        await span('logged', w + i, 'server', 'ok', 200, null);
      }
      await logs(p, 'ledger', w, 25, { error_code: 'ENOENT' }, 'ERROR');
      await logs(p, 'logged', w, 25, { status_code: 200, duration_ms: 12 });
    }
    await evaluate(p, 0);
    await evaluate(p, 30);
    const found = await incidents(p);
    expect(found).toHaveLength(1);
    expect(found[0]!.affected_services).toEqual(['ledger']);
    const windows = await pool.query(
      `SELECT scope_key, metrics->>'request_count' AS n FROM platform.detector_windows
       WHERE project_id = $1 AND rule_id = 'error_rate_5xx' AND window_start = $2 ORDER BY 1`,
      [p, at(30)],
    );
    expect(windows.rows).toEqual([{ scope_key: 'test:ledger', n: '25' }, { scope_key: 'test:logged', n: '25' }]);
  });

  it('records missing telemetry as silence, not as health', async () => {
    const p = await project();
    await logs(p, 'billing', 0, 45, { status_code: 200, duration_ms: 20 });
    await evaluate(p, 30);
    expect(await results(p, 'telemetry_silence')).toEqual(['silence']);
    expect(await results(p, 'error_rate_5xx')).not.toContain('healthy');
    expect(await incidents(p)).toHaveLength(0);
  });

  it('records recovery once, and only after the failure stopped', async () => {
    const p = await project();
    for (const w of [0, 30]) await logs(p, 'billing', w, 25, { status_code: 503 }, 'ERROR');
    for (const w of [60, 90, 120, 150]) await logs(p, 'billing', w, 25, { status_code: 200, duration_ms: 20 });
    const observed = async () =>
      Number((await pool.query(`SELECT count(*) FROM platform.audit_events WHERE project_id = $1 AND action = 'incident.recovery_observed'`, [p])).rows[0].count);
    for (const w of [0, 30, 60, 90]) await evaluate(p, w);
    expect(await observed()).toBe(0);
    await evaluate(p, 120);
    await evaluate(p, 150);
    expect(await observed()).toBe(1);
  });
});
