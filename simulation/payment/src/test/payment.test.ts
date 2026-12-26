import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createLogger, httpJson } from '@incidentiq/sim-shared';
import { createPaymentServer } from '../app.js';

describe('sim-payment HTTP service', () => {
  const logLines: string[] = [];
  const logger = createLogger('sim-payment', {
    stream: {
      write(chunk: string) {
        logLines.push(chunk);
        return true;
      }
    }
  });
  const server = createPaymentServer({ logger });
  let baseUrl = '';

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('responds on /health and /ready', async () => {
    const health = await httpJson<{ status: string }>(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const ready = await httpJson<{ status: string }>(`${baseUrl}/ready`);
    assert.equal(ready.status, 200);
  });

  it('authorizes payment normally, fails with 503 when fault enabled, and recovers on DELETE', async () => {
    const ok = await httpJson<{ authorized: boolean; payment_ref: string }>(
      `${baseUrl}/payments/authorize`,
      {
        method: 'POST',
        body: { order_ref: 'ord-pay-1', amount_cents: 4500 }
      }
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.data.authorized, true);
    assert.ok(ok.data.payment_ref.startsWith('pay_sim_'));

    const enableFault = await httpJson<{ active: boolean }>(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'error_503', duration_seconds: 30 }
    });
    assert.equal(enableFault.status, 200);
    assert.equal(enableFault.data.active, true);

    const failed = await httpJson<{ error: string }>(`${baseUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-pay-2', amount_cents: 4500 }
    });
    assert.equal(failed.status, 503);
    assert.equal(failed.data.error, 'payment_provider_unavailable');

    const clearFault = await httpJson<{ active: boolean }>(`${baseUrl}/internal/fault`, {
      method: 'DELETE'
    });
    assert.equal(clearFault.status, 200);
    assert.equal(clearFault.data.active, false);

    const recovered = await httpJson<{ authorized: boolean }>(`${baseUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-pay-3', amount_cents: 4500 }
    });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.authorized, true);

    const allLogs = logLines.join('\n');
    assert.ok(!allLogs.includes('S01') && !allLogs.includes('benchmark') && !/simulated/i.test(allLogs));
  });

  it('supports deterministic error_rate, memory_pressure, and cpu_pressure modes', async () => {
    // Deterministic seeded error_rate
    await httpJson(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'error_rate', error_rate: 0.5, seed: 1234, duration_seconds: 30 }
    });
    const run1: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await httpJson(`${baseUrl}/payments/authorize`, {
        method: 'POST',
        body: { order_ref: `ord-er1-${i}`, amount_cents: 100 }
      });
      run1.push(r.status);
    }
    assert.ok(run1.includes(200) && run1.includes(503));

    // Re-seeding with identical seed produces exact same sequence
    await httpJson(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'error_rate', error_rate: 0.5, seed: 1234, duration_seconds: 30 }
    });
    const run2: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await httpJson(`${baseUrl}/payments/authorize`, {
        method: 'POST',
        body: { order_ref: `ord-er2-${i}`, amount_cents: 100 }
      });
      run2.push(r.status);
    }
    assert.deepEqual(run2, run1);

    // Bounded memory_pressure
    await httpJson(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'memory_pressure', memory_mb: 2, hold_ms: 20, duration_seconds: 30 }
    });
    const memResp = await httpJson<{ authorized: boolean }>(`${baseUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-mem-1', amount_cents: 100 }
    });
    assert.equal(memResp.status, 200);
    assert.equal(memResp.data.authorized, true);

    // Bounded cpu_pressure
    await httpJson(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'cpu_pressure', cpu_iterations: 2000, duration_seconds: 30 }
    });
    const cpuResp = await httpJson<{ authorized: boolean }>(`${baseUrl}/payments/authorize`, {
      method: 'POST',
      body: { order_ref: 'ord-cpu-1', amount_cents: 100 }
    });
    assert.equal(cpuResp.status, 200);
    assert.equal(cpuResp.data.authorized, true);

    await httpJson(`${baseUrl}/internal/fault`, { method: 'DELETE' });
  });
});
