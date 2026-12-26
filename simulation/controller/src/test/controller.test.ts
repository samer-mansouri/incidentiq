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

  let activeFault: Record<string, unknown> = { mode: 'none', status_code: 503 };
  let inventoryFault: Record<string, unknown> = { mode: 'none' };
  let orderFault: Record<string, unknown> = { mode: 'none' };
  let authFault: Record<string, unknown> = { mode: 'none' };
  const telemetryDropEvents: Array<{ active: boolean; drop_rate?: number }> = [];

  const paymentServer = createServiceServer({
    serviceName: 'sim-payment',
    logger: paymentLogger,
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<Record<string, unknown>>(req);
        activeFault = {
          status_code: 503,
          ...body,
          mode: body.mode ?? 'error_503'
        };
        sendJson(res, 200, { active: activeFault.mode !== 'none', ...activeFault }, traceCtx);
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        activeFault = { mode: 'none', status_code: 503 };
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/payments/authorize') {
        if (activeFault.mode === 'error_503') {
          sendJson(
            res,
            Number(activeFault.status_code ?? 503),
            { error: 'payment_provider_unavailable' },
            traceCtx
          );
          return;
        }
        sendJson(res, 200, { authorized: true, payment_ref: 'pay_sim_test' }, traceCtx);
      }
    }
  });

  const inventoryServer = createServiceServer({
    serviceName: 'sim-inventory',
    logger: paymentLogger,
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<Record<string, unknown>>(req);
        inventoryFault = { ...body, mode: body.mode ?? 'latency' };
        sendJson(res, 200, { active: inventoryFault.mode !== 'none', ...inventoryFault }, traceCtx);
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        inventoryFault = { mode: 'none' };
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
      }
    }
  });

  const orderServer = createServiceServer({
    serviceName: 'sim-order',
    logger: paymentLogger,
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<Record<string, unknown>>(req);
        orderFault = { ...body, mode: body.mode ?? 'db_error' };
        sendJson(res, 200, { active: orderFault.mode !== 'none', ...orderFault }, traceCtx);
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        orderFault = { mode: 'none' };
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
      }
    }
  });

  const authServer = createServiceServer({
    serviceName: 'sim-auth',
    logger: paymentLogger,
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<Record<string, unknown>>(req);
        authFault = { ...body, mode: body.mode ?? 'cache_unavailable' };
        sendJson(res, 200, { active: authFault.mode !== 'none', ...authFault }, traceCtx);
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        authFault = { mode: 'none' };
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
      }
    }
  });

  const store = new InMemoryBenchmarkStore();
  let controller: ControllerInstance;
  let paymentUrl = '';
  let inventoryUrl = '';
  let orderUrl = '';
  let authUrl = '';
  let controllerUrl = '';
  let operatorToken = '';

  before(async () => {
    await Promise.all([
      new Promise<void>((resolve) => paymentServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => inventoryServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => orderServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve))
    ]);
    paymentUrl = `http://127.0.0.1:${(paymentServer.address() as AddressInfo).port}`;
    inventoryUrl = `http://127.0.0.1:${(inventoryServer.address() as AddressInfo).port}`;
    orderUrl = `http://127.0.0.1:${(orderServer.address() as AddressInfo).port}`;
    authUrl = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`;

    controller = createControllerServer({
      store,
      logger,
      paymentUrl,
      inventoryUrl,
      orderUrl,
      authUrl,
      telemetryDropHandler: (active, params) => {
        telemetryDropEvents.push({ active, drop_rate: params?.drop_rate });
      },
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
    await Promise.all([
      new Promise<void>((resolve) => paymentServer.close(() => resolve())),
      new Promise<void>((resolve) => inventoryServer.close(() => resolve())),
      new Promise<void>((resolve) => orderServer.close(() => resolve())),
      new Promise<void>((resolve) => authServer.close(() => resolve()))
    ]);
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
      body: { scenario_id: 'S99', service: 'payment', duration_seconds: 30 }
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

  it('activates, expires, and resets S02, S03, S04, S05, and S10 scenarios', async () => {
    // S02: inventory latency
    const r2 = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 102, workload_config: DEFAULT_WORKLOAD }
    });
    const f2 = await httpJson<{ fault_id: string; active: boolean }>(
      `${controllerUrl}/demo/runs/${r2.data.id}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: {
          scenario_id: 'S02',
          service: 'inventory',
          duration_seconds: 5,
          parameters: { latency_ms: 900 }
        }
      }
    );
    assert.equal(f2.status, 201);
    assert.equal(inventoryFault.mode, 'latency');
    assert.equal(inventoryFault.latency_ms, 900);
    assert.equal(store.labels.get(f2.data.fault_id)?.expected_cause_category, 'latency_degradation');
    await sleep(220);
    assert.equal(inventoryFault.mode, 'none');
    await httpJson(`${controllerUrl}/demo/runs/${r2.data.id}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` }
    });

    // S03: DB connectivity failure on order
    const r3 = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 103, workload_config: DEFAULT_WORKLOAD }
    });
    const f3 = await httpJson<{ fault_id: string }>(
      `${controllerUrl}/demo/runs/${r3.data.id}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: { scenario_id: 'S03', service: 'order', duration_seconds: 30 }
      }
    );
    assert.equal(f3.status, 201);
    assert.equal(orderFault.mode, 'db_error');
    assert.equal(store.labels.get(f3.data.fault_id)?.expected_cause_category, 'database_connectivity');
    await httpJson(`${controllerUrl}/demo/runs/${r3.data.id}/faults/${f3.data.fault_id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(orderFault.mode, 'none');
    await httpJson(`${controllerUrl}/demo/runs/${r3.data.id}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` }
    });

    // S04: bounded pool contention on inventory
    const r4 = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 104, workload_config: DEFAULT_WORKLOAD }
    });
    const f4 = await httpJson<{ fault_id: string }>(
      `${controllerUrl}/demo/runs/${r4.data.id}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: {
          scenario_id: 'S04',
          service: 'inventory',
          duration_seconds: 30,
          parameters: { max_concurrent: 1, acquire_timeout_ms: 50 }
        }
      }
    );
    assert.equal(f4.status, 201);
    assert.equal(inventoryFault.mode, 'pool_contention');
    assert.equal(store.labels.get(f4.data.fault_id)?.expected_cause_category, 'pool_contention');
    await httpJson(`${controllerUrl}/demo/runs/${r4.data.id}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(inventoryFault.mode, 'none');

    // S05: cache failure on auth
    const r5 = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 105, workload_config: DEFAULT_WORKLOAD }
    });
    const f5 = await httpJson<{ fault_id: string }>(
      `${controllerUrl}/demo/runs/${r5.data.id}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: {
          scenario_id: 'S05',
          service: 'auth',
          duration_seconds: 30,
          parameters: { fallback_latency_ms: 350 }
        }
      }
    );
    assert.equal(f5.status, 201);
    assert.equal(authFault.mode, 'cache_unavailable');
    assert.equal(authFault.fallback_latency_ms, 350);
    assert.equal(store.labels.get(f5.data.fault_id)?.expected_cause_category, 'cache_failure');
    await httpJson(`${controllerUrl}/demo/runs/${r5.data.id}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(authFault.mode, 'none');

    // S10: incomplete telemetry drop/silence flag with watchdog expiration
    const r10 = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` },
      body: { demo_project_id: DEMO_PROJECT_ID, seed: 110, workload_config: DEFAULT_WORKLOAD }
    });
    const f10 = await httpJson<{ fault_id: string; active: boolean }>(
      `${controllerUrl}/demo/runs/${r10.data.id}/faults`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: {
          scenario_id: 'S10',
          service: 'collector',
          duration_seconds: 5,
          parameters: { drop_rate: 1.0 }
        }
      }
    );
    assert.equal(f10.status, 201);
    assert.equal(f10.data.active, true);
    const telActive = await httpJson<{ telemetry_dropped: boolean; drop_rate: number }>(
      `${controllerUrl}/internal/telemetry-state`
    );
    assert.equal(telActive.status, 200);
    assert.equal(telActive.data.telemetry_dropped, true);
    assert.equal(telActive.data.drop_rate, 1.0);
    assert.equal(store.labels.get(f10.data.fault_id)?.expected_incident, false);
    assert.equal(store.labels.get(f10.data.fault_id)?.expected_cause_category, null);

    await sleep(220);
    const telCleared = await httpJson<{ telemetry_dropped: boolean; drop_rate: number }>(
      `${controllerUrl}/internal/telemetry-state`
    );
    assert.equal(telCleared.data.telemetry_dropped, false);
    assert.equal(telCleared.data.drop_rate, 0);
    assert.ok(telemetryDropEvents.some((e) => e.active === true));
    assert.ok(telemetryDropEvents.some((e) => e.active === false));
    await httpJson(`${controllerUrl}/demo/runs/${r10.data.id}/stop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${operatorToken}` }
    });
  });

  it('activates and clears extended scenarios S06, S07, S08, S11, S12, S13, S14, S15, S16, and S17', async () => {
    const cases: Array<{
      scenario_id: string;
      service: string;
      expectedCategory: string;
      expectedOrigin: string;
      parameters?: Record<string, string | number | boolean>;
      verify: () => void;
      verifyCleared: () => void;
    }> = [
      {
        scenario_id: 'S06',
        service: 'inventory',
        expectedCategory: 'slow_query',
        expectedOrigin: 'inventory',
        parameters: { query_delay_seconds: 1.5 },
        verify: () => {
          assert.equal(inventoryFault.mode, 'slow_query');
          assert.equal(inventoryFault.query_delay_seconds, 1.5);
        },
        verifyCleared: () => assert.equal(inventoryFault.mode, 'none')
      },
      {
        scenario_id: 'S07',
        service: 'inventory',
        expectedCategory: 'database_deadlock',
        expectedOrigin: 'inventory',
        verify: () => assert.equal(inventoryFault.mode, 'deadlock'),
        verifyCleared: () => assert.equal(inventoryFault.mode, 'none')
      },
      {
        scenario_id: 'S08',
        service: 'order',
        expectedCategory: 'retry_storm',
        expectedOrigin: 'order',
        parameters: { max_retries: 4 },
        verify: () => {
          assert.equal(orderFault.mode, 'retry_storm');
          assert.equal(orderFault.max_retries, 4);
          assert.equal(activeFault.mode, 'error_503');
        },
        verifyCleared: () => {
          assert.equal(orderFault.mode, 'none');
          assert.equal(activeFault.mode, 'none');
        }
      },
      {
        scenario_id: 'S11',
        service: 'order',
        expectedCategory: 'bad_release',
        expectedOrigin: 'order',
        verify: () => assert.equal(orderFault.mode, 'bad_release'),
        verifyCleared: () => assert.equal(orderFault.mode, 'none')
      },
      {
        scenario_id: 'S12',
        service: 'inventory',
        expectedCategory: 'config_regression',
        expectedOrigin: 'inventory',
        verify: () => {
          assert.equal(inventoryFault.mode, 'pool_contention');
          assert.equal(inventoryFault.max_concurrent, 1);
        },
        verifyCleared: () => assert.equal(inventoryFault.mode, 'none')
      },
      {
        scenario_id: 'S13',
        service: 'payment',
        expectedCategory: 'cpu_pressure',
        expectedOrigin: 'payment',
        parameters: { cpu_iterations: 25_000 },
        verify: () => {
          assert.equal(activeFault.mode, 'cpu_pressure');
          assert.equal(activeFault.cpu_iterations, 25_000);
        },
        verifyCleared: () => assert.equal(activeFault.mode, 'none')
      },
      {
        scenario_id: 'S14',
        service: 'payment',
        expectedCategory: 'memory_pressure',
        expectedOrigin: 'payment',
        parameters: { memory_mb: 16 },
        verify: () => {
          assert.equal(activeFault.mode, 'memory_pressure');
          assert.equal(activeFault.memory_mb, 16);
        },
        verifyCleared: () => assert.equal(activeFault.mode, 'none')
      },
      {
        scenario_id: 'S15',
        service: 'payment',
        expectedCategory: 'transient_error_rate',
        expectedOrigin: 'payment',
        parameters: { error_rate: 0.18, seed: 7 },
        verify: () => {
          assert.equal(activeFault.mode, 'error_rate');
          assert.equal(activeFault.error_rate, 0.18);
          assert.equal(activeFault.seed, 7);
        },
        verifyCleared: () => assert.equal(activeFault.mode, 'none')
      },
      {
        scenario_id: 'S16',
        service: 'payment',
        expectedCategory: 'simultaneous_failures',
        expectedOrigin: 'payment',
        parameters: { error_rate: 0.25, fallback_latency_ms: 200 },
        verify: () => {
          assert.equal(activeFault.mode, 'error_rate');
          assert.equal(authFault.mode, 'cache_unavailable');
        },
        verifyCleared: () => {
          assert.equal(activeFault.mode, 'none');
          assert.equal(authFault.mode, 'none');
        }
      },
      {
        scenario_id: 'S17',
        service: 'inventory',
        expectedCategory: 'compound_timeout',
        expectedOrigin: 'inventory',
        parameters: { query_delay_seconds: 2.5, inventory_timeout_ms: 400 },
        verify: () => {
          assert.equal(inventoryFault.mode, 'slow_query');
          assert.equal(orderFault.mode, 'upstream_timeout');
          assert.equal(orderFault.inventory_timeout_ms, 400);
        },
        verifyCleared: () => {
          assert.equal(inventoryFault.mode, 'none');
          assert.equal(orderFault.mode, 'none');
        }
      }
    ];

    for (const tc of cases) {
      const run = await httpJson<{ id: string }>(`${controllerUrl}/demo/runs`, {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: { demo_project_id: DEMO_PROJECT_ID, seed: 200, workload_config: DEFAULT_WORKLOAD }
      });
      assert.equal(run.status, 201);

      const fault = await httpJson<{ fault_id: string }>(
        `${controllerUrl}/demo/runs/${run.data.id}/faults`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${operatorToken}` },
          body: {
            scenario_id: tc.scenario_id,
            service: tc.service,
            duration_seconds: 30,
            ...(tc.parameters ? { parameters: tc.parameters } : {})
          }
        }
      );
      assert.equal(fault.status, 201, `Expected 201 for ${tc.scenario_id}`);
      tc.verify();

      const label = store.labels.get(fault.data.fault_id);
      assert.ok(label);
      assert.equal(label.expected_cause_category, tc.expectedCategory);
      assert.equal(label.expected_origin_service, tc.expectedOrigin);
      assert.equal(label.expected_incident, true);

      const del = await httpJson(
        `${controllerUrl}/demo/runs/${run.data.id}/faults/${fault.data.fault_id}`,
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${operatorToken}` }
        }
      );
      assert.equal(del.status, 200);
      tc.verifyCleared();

      await httpJson(`${controllerUrl}/demo/runs/${run.data.id}/stop`, {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` }
      });
    }
  });

  it('isolates benchmark ground truth from application logs and non-benchmark schemas', async () => {
    const allLogs = logLines.join('\n');
    for (const forbidden of [
      'S00',
      'S01',
      'S02',
      'S03',
      'S04',
      'S05',
      'S06',
      'S07',
      'S08',
      'S09',
      'S10',
      'S11',
      'S12',
      'S13',
      'S14',
      'S15',
      'S16',
      'S17',
      'dependency_outage',
      'latency_degradation',
      'database_connectivity',
      'pool_contention',
      'cache_failure',
      'slow_query',
      'database_deadlock',
      'retry_storm',
      'bad_release',
      'config_regression',
      'cpu_pressure',
      'memory_pressure',
      'transient_error_rate',
      'simultaneous_failures',
      'compound_timeout',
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
