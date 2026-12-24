import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { QueryResult, QueryResultRow } from 'pg';
import { createLogger, createServiceServer, httpJson, readJsonBody, sendJson } from '@incidentiq/sim-shared';
import { createControllerServer, type ControllerInstance } from '../app.js';
import { signOperatorJwt } from '../auth.js';
import { InMemoryBenchmarkStore, PgBenchmarkStore, type BenchmarkQueryable } from '../benchmark-store.js';

const JWT_SECRET = 'test-jwt-secret-minimum-32-characters-long';
const DEMO_PROJECT_ID = '33333333-3333-4333-8333-333333333301';

const DEFAULT_WORKLOAD = {
  target_rps: 10,
  duration_seconds: 60,
  warmup_seconds: 5,
  mix: {
    browse: 0.55,
    auth: 0.15,
    checkout: 0.25,
    order_lookup: 0.05
  }
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('sim-controller HTTP service', () => {
  const logLines: string[] = [];
  const logger = createLogger('sim-controller', {
    stream: {
      write(chunk: string) {
        logLines.push(chunk);
        return true;
      }
    }
  });
  const paymentLogger = createLogger('sim-payment', {
    stream: {
      write() {
        return true;
      }
    }
  });

  let activeFault: { mode: string; status_code: number } = { mode: 'none', status_code: 503 };
  const paymentServer = createServiceServer({
    serviceName: 'sim-payment',
    logger: paymentLogger,
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<{ mode?: string; status_code?: number }>(req);
        activeFault = {
          mode: body.mode ?? 'error_503',
          status_code: body.status_code ?? 503
        };
        sendJson(res, 200, { active: activeFault.mode !== 'none', mode: activeFault.mode }, traceCtx);
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        activeFault = { mode: 'none', status_code: 503 };
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/payments/authorize') {
        if (activeFault.mode === 'error_503') {
          sendJson(res, activeFault.status_code, { error: 'payment_provider_unavailable' }, traceCtx);
          return;
        }
        sendJson(res, 200, { authorized: true, payment_ref: 'pay_sim_test' }, traceCtx);
      }
    }
  });
  const store = new InMemoryBenchmarkStore();
  let controller: ControllerInstance;
  let paymentUrl = '';
  let controllerUrl = '';
  let operatorToken = '';

  before(async () => {
    await new Promise<void>((resolve) => paymentServer.listen(0, '127.0.0.1', resolve));
    const payAddr = paymentServer.address() as AddressInfo;
    paymentUrl = `http://127.0.0.1:${payAddr.port}`;

    controller = createControllerServer({
      store,
      logger,
      paymentUrl,
      appEnv: 'simulation',
      jwtSecret: JWT_SECRET,
      watchdogScaleMs: 25
    });

    await new Promise<void>((resolve) => controller.server.listen(0, '127.0.0.1', resolve));
    const ctrlAddr = controller.server.address() as AddressInfo;
    controllerUrl = `http://127.0.0.1:${ctrlAddr.port}`;

    operatorToken = signOperatorJwt({ sub: 'op-1', role: 'demo-operator' }, JWT_SECRET);
  });

  after(async () => {
    await controller.close();
    await new Promise<void>((resolve) => paymentServer.close(() => resolve()));
  });

  it('responds on /health and /ready', async () => {
    const health = await httpJson<{ status: string }>(`${controllerUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');

    const ready = await httpJson<{ status: string }>(`${controllerUrl}/ready`);
    assert.equal(ready.status, 200);
    assert.equal(ready.data.status, 'ready');
  });

  it('rejects unauthorized, wrong-role, and non-simulation requests', async () => {
    const unauth = await httpJson(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 42, workload_config: DEFAULT_WORKLOAD }
    });
    assert.equal(unauth.status, 401);

    const badSig = signOperatorJwt({ sub: 'op-1', role: 'demo-operator' }, 'wrong-secret');
    const badSigResp = await httpJson(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${badSig}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 42, workload_config: DEFAULT_WORKLOAD }
    });
    assert.equal(badSigResp.status, 401);

    const viewerToken = signOperatorJwt({ sub: 'viewer-1', role: 'viewer' }, JWT_SECRET);
    const forbiddenResp = await httpJson(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${viewerToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 42, workload_config: DEFAULT_WORKLOAD }
    });
    assert.equal(forbiddenResp.status, 403);

    // Non-simulation APP_ENV rejection
    const prodController = createControllerServer({
      store: new InMemoryBenchmarkStore(),
      logger,
      paymentUrl,
      appEnv: 'production',
      jwtSecret: JWT_SECRET
    });
    await new Promise<void>((resolve) => prodController.server.listen(0, '127.0.0.1', resolve));
    const prodAddr = prodController.server.address() as AddressInfo;
    try {
      const nonSimResp = await httpJson<{ error: string }>(
        `http://127.0.0.1:${prodAddr.port}/demo/runs`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${operatorToken}` },
          body: { demo_project_id: DEMO_PROJECT_ID, seed: 42, workload_config: DEFAULT_WORKLOAD }
        }
      );
      assert.equal(nonSimResp.status, 403);
      assert.equal(nonSimResp.data.error, 'simulation_disabled');
    } finally {
      await prodController.close();
    }
  });

  it('rejects non-allowlisted scenarios and out-of-range parameters', async () => {
    const runResp = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 42, workload_config: DEFAULT_WORKLOAD }
    });
    assert.equal(runResp.status, 201);

    const badScenario = await httpJson(`${controllerUrl}/demo/runs/${runResp.data.id}/faults`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { scenario_id: 'S02', service: 'payment', duration_seconds: 30 }
    });
    assert.equal(badScenario.status, 400);

    const badDuration = await httpJson(`${controllerUrl}/demo/runs/${runResp.data.id}/faults`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { scenario_id: 'S01', service: 'payment', duration_seconds: 301 }
    });
    assert.equal(badDuration.status, 400);

    const badRps = await httpJson(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: {
        demo_project_id: DEMO_PROJECT_ID,
        seed: 42,
        workload_config: { ...DEFAULT_WORKLOAD, target_rps: 31 }
      }
    });
    assert.equal(badRps.status, 400);

    await httpJson(`${controllerUrl}/demo/runs/${runResp.data.id}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` }
    });
  });

  it('handles healthy baseline S00 without injecting faults', async () => {
    const createResp = await httpJson<{ id: string; state: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 42, workload_config: DEFAULT_WORKLOAD }
    });
    assert.equal(createResp.status, 201);
    assert.equal(createResp.data.state, 'RUNNING');

    const baselineFault = await httpJson<{ fault_id: string; active: boolean }>(
      `${controllerUrl}/demo/runs/${createResp.data.id}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: { scenario_id: 'S00', service: 'payment', duration_seconds: 30 }
      }
    );
    assert.equal(baselineFault.status, 201);
    assert.equal(baselineFault.data.active, false);

    const payOk = await httpJson<{ authorized: boolean }>(`${paymentUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-s00-1', amount_cents: 1800 }
    });
    assert.equal(payOk.status, 200);
    assert.equal(payOk.data.authorized, true);

    const label = store.labels.get(baselineFault.data.fault_id);
    assert.ok(label);
    assert.equal(label.scenario_id, 'S00');
    assert.equal(label.expected_incident, false);

    const stopResp = await httpJson<{ state: string; finished_at: string | null }>(
      `${controllerUrl}/demo/runs/${createResp.data.id}/stop`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` }
      }
    );
    assert.equal(stopResp.status, 200);
    assert.equal(stopResp.data.state, 'FINISHED');
    assert.ok(stopResp.data.finished_at);
  });

  it('activates S01 payment outage and automatically expires via watchdog timer', async () => {
    const createResp = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 42, workload_config: DEFAULT_WORKLOAD }
    });
    assert.equal(createResp.status, 201);
    const runId = createResp.data.id;

    // duration_seconds=5 with watchdogScaleMs=25 -> expires in 125ms
    const faultResp = await httpJson<{ fault_id: string; active: boolean }>(
      `${controllerUrl}/demo/runs/${runId}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: { scenario_id: 'S01', service: 'payment', duration_seconds: 5 }
      }
    );
    assert.equal(faultResp.status, 201);
    assert.equal(faultResp.data.active, true);

    const duringFault = await httpJson<{ error: string }>(`${paymentUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-s01-1', amount_cents: 4500 }
    });
    assert.equal(duringFault.status, 503);

    const activeRun = await httpJson<{ state: string }>(`${controllerUrl}/demo/runs/${runId}`, {
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(activeRun.data.state, 'FAULT_ACTIVE');

    // Wait for watchdog expiration
    await sleep(220);

    const afterExpiry = await httpJson<{ authorized: boolean }>(`${paymentUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-s01-2', amount_cents: 4500 }
    });
    assert.equal(afterExpiry.status, 200);
    assert.equal(afterExpiry.data.authorized, true);

    const recoveredRun = await httpJson<{ state: string }>(`${controllerUrl}/demo/runs/${runId}`, {
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(recoveredRun.data.state, 'RECOVERING');

    const label = store.labels.get(faultResp.data.fault_id);
    assert.ok(label);
    assert.equal(label.scenario_id, 'S01');
    assert.equal(label.expected_incident, true);
    assert.equal(label.expected_cause_category, 'dependency_outage');
    assert.equal(label.expected_origin_service, 'payment');
    assert.ok(label.fault_cleared_at);

    const stopResp = await httpJson<{ state: string }>(`${controllerUrl}/demo/runs/${runId}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(stopResp.status, 200);
    assert.equal(stopResp.data.state, 'FINISHED');
  });

  it('activates transient S09 and clears on DELETE and on stop', async () => {
    const createResp = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 99, workload_config: DEFAULT_WORKLOAD }
    });
    const runId = createResp.data.id;

    const faultResp = await httpJson<{ fault_id: string; active: boolean }>(
      `${controllerUrl}/demo/runs/${runId}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: { scenario_id: 'S09', service: 'payment', duration_seconds: 60 }
      }
    );
    assert.equal(faultResp.status, 201);
    assert.equal(faultResp.data.active, true);

    const label = store.labels.get(faultResp.data.fault_id);
    assert.ok(label);
    assert.equal(label.scenario_id, 'S09');
    assert.equal(label.expected_incident, false);
    assert.equal(label.expected_cause_category, 'transient_fault');

    const delResp = await httpJson<{ active: boolean; cleared_at: string }>(
      `${controllerUrl}/demo/runs/${runId}/faults/${faultResp.data.fault_id}`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${operatorToken}` }
      }
    );
    assert.equal(delResp.status, 200);
    assert.equal(delResp.data.active, false);
    assert.ok(delResp.data.cleared_at);

    const payRecovered = await httpJson<{ authorized: boolean }>(`${paymentUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-s09-1', amount_cents: 800 }
    });
    assert.equal(payRecovered.status, 200);

    // Re-activate S09 and verify /stop clears it automatically
    const secondFault = await httpJson<{ fault_id: string }>(
      `${controllerUrl}/demo/runs/${runId}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: { scenario_id: 'S09', service: 'payment', duration_seconds: 60 }
      }
    );
    assert.equal(secondFault.status, 201);

    const stopResp = await httpJson<{ state: string }>(`${controllerUrl}/demo/runs/${runId}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(stopResp.status, 200);
    assert.equal(stopResp.data.state, 'FINISHED');

    const payAfterStop = await httpJson<{ authorized: boolean }>(`${paymentUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-s09-2', amount_cents: 800 }
    });
    assert.equal(payAfterStop.status, 200);
  });

  it('isolates benchmark ground truth from application logs and non-benchmark schemas', async () => {
    const allLogs = logLines.join('\n');
    for (const forbidden of [
      'S00',
      'S01',
      'S09',
      'dependency_outage',
      'transient_fault',
      'expected_incident',
      'benchmark_labels'
    ]) {
      assert.ok(!allLogs.includes(forbidden), `Logs must not contain ${forbidden}`);
    }
    for (const labelId of store.labels.keys()) {
      assert.ok(!allLogs.includes(labelId), 'Logs must not contain fault/label IDs');
    }

    const queries: string[] = [];
    const spyDb: BenchmarkQueryable = {
      async query<R extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<R>> {
        queries.push(text);
        return {
          rows: [
            {
              id: '44444444-4444-4444-8444-444444444401',
              demo_project_id: DEMO_PROJECT_ID,
              seed: 42,
              workload_config: DEFAULT_WORKLOAD,
              state: 'RUNNING',
              started_at: new Date(),
              finished_at: null,
              run_id: '44444444-4444-4444-8444-444444444401',
              scenario_id: 'S01',
              expected_incident: true,
              expected_cause_category: 'dependency_outage',
              expected_origin_service: 'payment',
              fault_params: {},
              fault_started_at: new Date(),
              fault_cleared_at: null,
              created_at: new Date()
            }
          ],
          command: 'SELECT',
          rowCount: 1,
          oid: 0,
          fields: []
        } as unknown as QueryResult<R>;
      }
    };

    const pgStore = new PgBenchmarkStore(spyDb);
    await pgStore.createRun({
      demo_project_id: DEMO_PROJECT_ID,
      seed: 42,
      workload_config: DEFAULT_WORKLOAD,
      state: 'RUNNING',
      started_at: new Date().toISOString()
    });
    await pgStore.createLabel({
      run_id: '44444444-4444-4444-8444-444444444401',
      scenario_id: 'S01',
      expected_incident: true,
      expected_cause_category: 'dependency_outage',
      expected_origin_service: 'payment',
      fault_params: {},
      fault_started_at: new Date().toISOString()
    });

    assert.equal(queries.length, 2);
    for (const q of queries) {
      assert.ok(q.includes('benchmark.'), 'Queries must target benchmark schema');
      assert.ok(!q.includes('platform.') && !q.includes('simulation.'));
    }
  });
});
