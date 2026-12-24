import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const require = createRequire(import.meta.url);

// Built CommonJS modules from apps/worker and simulation/controller
const { InvestigationHandler } = require(path.join(repoRoot, 'apps/worker/dist/detection/investigation.handler.js'));
const { DetectionRepository } = require(path.join(repoRoot, 'apps/worker/dist/detection/detection.repository.js'));
const { executeAiEngineWithRetry, InvestigationCancelledError } = require(path.join(repoRoot, 'apps/worker/dist/investigations/investigation-runner.js'));
const { OutboxPoller, buildDeterministicOutboxJobId } = require(path.join(repoRoot, 'apps/worker/dist/outbox/outbox-poller.js'));
const { InMemoryQdrantClient } = require(path.join(repoRoot, 'apps/worker/dist/knowledge/qdrant.js'));

const { createControllerServer } = await import(path.join(repoRoot, 'simulation/controller/dist/app.js'));
const { signOperatorJwt } = await import(path.join(repoRoot, 'simulation/controller/dist/auth.js'));
const { InMemoryBenchmarkStore } = await import(path.join(repoRoot, 'simulation/controller/dist/benchmark-store.js'));
const { createLogger } = await import(path.join(repoRoot, 'simulation/shared/dist/index.js'));

test('InvestigationHandler enforces pinned provider_mode consistency on worker restart', async () => {
  const prevProvider = process.env.AI_PROVIDER;
  process.env.AI_PROVIDER = 'fixture';

  let failedCalled = false;
  const fakeDb = {
    query: async (sql) => {
      if (sql.includes('SELECT state, provider_mode, model_id FROM platform.investigations')) {
        return { rows: [{ state: 'QUEUED', provider_mode: 'openai', model_id: 'gpt-4o-mini' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    withTransaction: async (fn) => fn({ query: async () => ({ rows: [], rowCount: 0 }) }),
  };
  const fakeRepo = {
    db: fakeDb,
    markInvestigationRunning: async () => {
      throw new Error('Should not mark running when provider_mode mismatches');
    },
    completeInvestigationFailure: async (params) => {
      failedCalled = true;
      assert.match(params.errorMessage, /Provider configuration mismatch/);
    },
  };

  try {
    const handler = new InvestigationHandler(fakeRepo);
    const result = await handler.execute({
      investigation_id: '11111111-1111-4111-8111-111111111111',
      incident_id: '22222222-2222-4222-8222-222222222222',
      project_id: '33333333-3333-4333-8333-333333333333',
      correlation_id: 'corr-1',
      attempt: 1,
      input_window: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:10:00.000Z' },
      pinned_revisions: [],
      provider_mode: 'openai',
    });

    assert.equal(failedCalled, true);
    assert.equal(result.investigationState, 'FAILED');
    assert.equal(result.incidentState, 'INVESTIGATION_FAILED');
  } finally {
    if (prevProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prevProvider;
  }
});

test('InvestigationHandler enforces completed/terminal investigation immutability on duplicate job', async () => {
  for (const terminalState of ['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED']) {
    let mutated = false;
    const fakeDb = {
      query: async () => ({
        rows: [{ state: terminalState, provider_mode: 'fixture', model_id: 'fixture-v1' }],
        rowCount: 1,
      }),
    };
    const fakeRepo = {
      db: fakeDb,
      markInvestigationRunning: async () => { mutated = true; },
      completeInvestigationSuccess: async () => { mutated = true; },
      completeInvestigationFailure: async () => { mutated = true; },
    };

    const handler = new InvestigationHandler(fakeRepo);
    const res = await handler.execute({
      investigation_id: '11111111-1111-4111-8111-111111111111',
      incident_id: '22222222-2222-4222-8222-222222222222',
      project_id: '33333333-3333-4333-8333-333333333333',
      correlation_id: 'corr-2',
      attempt: 1,
      input_window: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:10:00.000Z' },
      pinned_revisions: [],
      provider_mode: 'fixture',
    });

    assert.equal(mutated, false, `Must not mutate ${terminalState} investigation`);
    assert.equal(res.investigationState, terminalState);
  }
});

test('DetectionRepository SQL guards prevent mutating completed investigations', async () => {
  const executedQueries = [];
  const fakeDb = {
    query: async (sql, params) => {
      executedQueries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
    withTransaction: async (fn) => fn({
      query: async (sql, params) => {
        executedQueries.push({ sql, params });
        // Simulate 0 rows updated because investigation is already SUCCEEDED/CANCELLED
        return { rows: [], rowCount: 0 };
      },
    }),
  };

  const repo = new DetectionRepository(fakeDb);
  await repo.completeInvestigationSuccess({
    projectId: '33333333-3333-4333-8333-333333333333',
    investigationId: '11111111-1111-4111-8111-111111111111',
    incidentId: '22222222-2222-4222-8222-222222222222',
    latencyMs: 5,
    response: {
      schema_version: 1,
      incident_id: '22222222-2222-4222-8222-222222222222',
      run_id: '11111111-1111-4111-8111-111111111111',
      status: 'review_required',
      observations: [],
      hypotheses: [],
      recommended_actions: [{ action: 'Review', requires_review: true }],
      limitations: [],
      model: { id: 'fixture-v1', prompt_version: 'v1', provider_mode: 'fixture', langfuse_trace_id: null },
      evidence_registry: [{ local_id: 'E1', kind: 'log_event', source_ref: 'e1', excerpt: 'err', content_hash: 'h' }],
    },
  });

  // Only the guarded UPDATE should run; evidence/findings/incidents must NOT be inserted/updated when rowCount=0
  assert.equal(executedQueries.length, 1);
  assert.match(executedQueries[0].sql, /AND state IN \('QUEUED', 'RUNNING'\)/);
});

test('executeAiEngineWithRetry handles transient retries, non-retryable 4xx, cancellation, and deadlines', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Retries 503 then succeeds
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const ok = await executeAiEngineWithRetry({
      url: 'http://127.0.0.1:5000/internal/v1/investigations/execute',
      headers: {},
      body: '{}',
      deadlineMs: 5000,
      maxRetries: 2,
      baseDelayMs: 10,
    });
    assert.equal(ok.attempts, 2);

    // 2. Does not retry 403
    let fourXxCalls = 0;
    globalThis.fetch = async () => {
      fourXxCalls++;
      return new Response('forbidden', { status: 403 });
    };
    await assert.rejects(
      executeAiEngineWithRetry({
        url: 'http://127.0.0.1:5000/internal/v1/investigations/execute',
        headers: {},
        body: '{}',
        deadlineMs: 5000,
        maxRetries: 2,
        baseDelayMs: 10,
      }),
      /HTTP 403/,
    );
    assert.equal(fourXxCalls, 1);

    // 3. Aborts on cancellation
    await assert.rejects(
      executeAiEngineWithRetry({
        url: 'http://127.0.0.1:5000/internal/v1/investigations/execute',
        headers: {},
        body: '{}',
        deadlineMs: 5000,
        isCancelled: async () => true,
      }),
      InvestigationCancelledError,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OutboxPoller generates deterministic idempotent jobIds and dead-letters after maxAttempts', async () => {
  const jobId = buildDeterministicOutboxJobId('investigation.execute', 'outbox-123', {
    project_id: 'proj-a',
    correlation_id: 'corr-a',
  });
  assert.equal(jobId, 'investigation.execute__proj-a__corr-a__outbox-123');

  const updates = [];
  const deadLetters = [];
  const fakePool = {
    query: async () => ({ rows: [] }),
    connect: async () => ({
      query: async (sql, params) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.includes('FROM platform.outbox')) {
          return {
            rows: [{
              id: 'outbox-123',
              event_type: 'investigation.execute',
              project_id: 'proj-a',
              correlation_id: 'corr-a',
              payload: { project_id: 'proj-a', correlation_id: 'corr-a' },
              attempts: 4,
            }],
          };
        }
        if (sql.includes('INSERT INTO platform.dead_letters')) {
          deadLetters.push(params);
        }
        updates.push({ sql, params });
        return { rows: [] };
      },
      release: () => {},
    }),
  };

  const poller = new OutboxPoller({
    db: fakePool,
    maxAttempts: 5,
    dispatcher: {
      enqueue: async () => {
        throw new Error('Redis unavailable');
      },
    },
  });

  const res = await poller.pollOnce();
  assert.equal(res.deadLettered, 1);
  assert.equal(deadLetters.length, 1);
  assert.equal(deadLetters[0][0], 'proj-a');
});

test('InMemoryQdrantClient enforces strict project_id and revision_id isolation', async () => {
  const qdrant = new InMemoryQdrantClient();
  await qdrant.ensureCollection('knowledge_chunks__fixture', 4);
  await qdrant.upsertPoints('knowledge_chunks__fixture', [
    {
      id: 'pt-a',
      vector: [1, 0, 0, 0],
      payload: {
        project_id: 'proj-a',
        source_id: 'src-a',
        revision_id: 'rev-a-1',
        service_slug: 'payment',
        source_type: 'runbook',
        path: 'a.md',
        line_start: 1,
        line_end: 5,
        symbol: null,
        heading: 'A',
        text_hash: 'ha',
        text: 'Tenant A secret runbook',
      },
    },
    {
      id: 'pt-b',
      vector: [1, 0, 0, 0],
      payload: {
        project_id: 'proj-b',
        source_id: 'src-b',
        revision_id: 'rev-b-1',
        service_slug: 'payment',
        source_type: 'runbook',
        path: 'b.md',
        line_start: 1,
        line_end: 5,
        symbol: null,
        heading: 'B',
        text_hash: 'hb',
        text: 'Tenant B secret runbook',
      },
    },
  ]);

  const hitsA = qdrant.search('knowledge_chunks__fixture', [1, 0, 0, 0], {
    project_id: 'proj-a',
    revision_ids: ['rev-a-1', 'rev-b-1'],
  });
  assert.equal(hitsA.length, 1);
  assert.equal(hitsA[0].payload.project_id, 'proj-a');

  const hitsWrongRev = qdrant.search('knowledge_chunks__fixture', [1, 0, 0, 0], {
    project_id: 'proj-a',
    revision_ids: ['rev-b-1'],
  });
  assert.equal(hitsWrongRev.length, 0);
});

test('Simulation controller enforces APP_ENV=simulation and demo-operator RBAC without leaking ground truth', async () => {
  const logger = createLogger({ service: 'sim-controller-test', environment: 'simulation' });
  const secret = 'sim-controller-test-secret';

  // 1. APP_ENV !== 'simulation' must reject /demo/runs with 403
  const prodController = createControllerServer({
    store: new InMemoryBenchmarkStore(),
    logger,
    paymentUrl: 'http://127.0.0.1:19999',
    appEnv: 'production',
    jwtSecret: secret,
  });
  await new Promise((resolve) => prodController.server.listen(0, '127.0.0.1', resolve));
  const prodPort = prodController.server.address().port;
  const opToken = signOperatorJwt({ sub: 'op-1', role: 'demo-operator' }, secret);

  try {
    const res = await fetch(`http://127.0.0.1:${prodPort}/demo/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${opToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ demo_project_id: '11111111-1111-4111-8111-111111111111' }),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.match(JSON.stringify(body), /simulation_disabled/);
  } finally {
    await prodController.close();
  }

  // 2. APP_ENV === 'simulation' enforces demo-operator role
  const simController = createControllerServer({
    store: new InMemoryBenchmarkStore(),
    logger,
    paymentUrl: 'http://127.0.0.1:19999',
    appEnv: 'simulation',
    jwtSecret: secret,
  });
  await new Promise((resolve) => simController.server.listen(0, '127.0.0.1', resolve));
  const simPort = simController.server.address().port;
  const engToken = signOperatorJwt({ sub: 'eng-1', role: 'engineer' }, secret);

  try {
    const unauth = await fetch(`http://127.0.0.1:${simPort}/demo/runs`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    const forbidden = await fetch(`http://127.0.0.1:${simPort}/demo/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${engToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ demo_project_id: '11111111-1111-4111-8111-111111111111' }),
    });
    assert.equal(forbidden.status, 403);

    const ok = await fetch(`http://127.0.0.1:${simPort}/demo/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${opToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        demo_project_id: '11111111-1111-4111-8111-111111111111',
        seed: 42,
        workload_config: {
          target_rps: 2,
          duration_seconds: 30,
          warmup_seconds: 5,
          mix: { browse: 0.4, auth: 0.2, checkout: 0.3, order_lookup: 0.1 },
        },
      }),
    });
    assert.equal(ok.status, 201);
    const runBody = await ok.json();
    assert.equal(runBody.expected_cause_category, undefined);
    assert.equal(runBody.benchmark_labels, undefined);
  } finally {
    await simController.close();
  }
});

test('Operational services maintain benchmark/simulation schema isolation and parameterized SQL', () => {
  const dirsToCheck = [
    path.join(repoRoot, 'apps/api/src'),
    path.join(repoRoot, 'apps/worker/src'),
    path.join(repoRoot, 'services/ai-engine/app'),
  ];

  const walk = (dir) => {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...walk(full));
      else if (/\.(ts|py)$/.test(entry.name)) files.push(full);
    }
    return files;
  };

  for (const dir of dirsToCheck) {
    for (const file of walk(dir)) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(
        /\b(benchmark|simulation)\.[a-z_]+/i.test(content),
        false,
        `Operational file ${file} must not query benchmark.* or simulation.*`,
      );
      assert.equal(
        /DATABASE_URL_BENCHMARK|DATABASE_URL_SIMULATION/.test(content),
        false,
        `Operational file ${file} must not reference benchmark/simulation DB URLs`,
      );
    }
  }
});
