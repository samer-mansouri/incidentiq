import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import {
  createInMemorySimDb,
  createLogger,
  DEMO_PRODUCTS,
  httpJson,
  seedSimulationData
} from '@incidentiq/sim-shared';
import { createInventoryServer } from '../app.js';

describe('sim-inventory HTTP service', () => {
  const db = createInMemorySimDb();
  const logger = createLogger('sim-inventory', { stream: { write: () => true } });
  const server = createInventoryServer({ db, logger });
  let baseUrl = '';

  before(async () => {
    await seedSimulationData(db);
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
    assert.equal(health.data.status, 'ok');

    const ready = await httpJson<{ status: string }>(`${baseUrl}/ready`);
    assert.equal(ready.status, 200);
    assert.equal(ready.data.status, 'ready');
  });

  it('lists products, reserves stock, rejects insufficient stock, and releases reservation', async () => {
    const list = await httpJson<{ products: Array<{ id: string; stock_qty: number }> }>(
      `${baseUrl}/products`
    );
    assert.equal(list.status, 200);
    assert.equal(list.data.products.length, DEMO_PRODUCTS.length);

    const target = DEMO_PRODUCTS[0]!;
    const reserve = await httpJson<{ order_ref: string; reservations: unknown[] }>(
      `${baseUrl}/inventory/reserve`,
      {
        method: 'POST',
        body: {
          order_ref: 'ord-inv-1',
          items: [{ product_id: target.id, quantity: 3 }]
        }
      }
    );
    assert.equal(reserve.status, 201);
    assert.equal(reserve.data.reservations.length, 1);
    assert.equal(db.state.products.find((p) => p.id === target.id)?.stock_qty, target.stock_qty - 3);

    const overReserve = await httpJson(`${baseUrl}/inventory/reserve`, {
      method: 'POST',
      body: {
        order_ref: 'ord-inv-2',
        items: [{ product_id: target.id, quantity: 99999 }]
      }
    });
    assert.equal(overReserve.status, 409);

    const release = await httpJson<{ released_count: number }>(`${baseUrl}/inventory/release`, {
      method: 'POST',
      body: { order_ref: 'ord-inv-1' }
    });
    assert.equal(release.status, 200);
    assert.equal(release.data.released_count, 1);
    assert.equal(db.state.products.find((p) => p.id === target.id)?.stock_qty, target.stock_qty);
  });

  it('supports S02 latency, S03 db_error, and S04 bounded pool_contention via /internal/fault', async () => {
    const target = DEMO_PRODUCTS[0]!;

    // S02: bounded latency on /inventory/reserve
    const latSet = await httpJson<{ active: boolean; mode: string }>(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'latency', latency_ms: 80, duration_seconds: 30 }
    });
    assert.equal(latSet.status, 200);
    assert.equal(latSet.data.active, true);
    assert.equal(latSet.data.mode, 'latency');

    const t0 = Date.now();
    const delayedReserve = await httpJson(`${baseUrl}/inventory/reserve`, {
      method: 'POST',
      body: { order_ref: 'ord-inv-lat', items: [{ product_id: target.id, quantity: 1 }] }
    });
    assert.equal(delayedReserve.status, 201);
    assert.ok(Date.now() - t0 >= 70);
    await httpJson(`${baseUrl}/inventory/release`, {
      method: 'POST',
      body: { order_ref: 'ord-inv-lat' }
    });
    await httpJson(`${baseUrl}/internal/fault`, { method: 'DELETE' });

    // S03: db_error toggle
    const dbFault = await httpJson<{ active: boolean; mode: string }>(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'db_error', status_code: 503, duration_seconds: 30 }
    });
    assert.equal(dbFault.status, 200);
    assert.equal(dbFault.data.mode, 'db_error');

    const failedProducts = await httpJson<{ error: string }>(`${baseUrl}/products`);
    assert.equal(failedProducts.status, 503);
    assert.equal(failedProducts.data.error, 'db_connection_unavailable');

    await httpJson(`${baseUrl}/internal/fault`, { method: 'DELETE' });
    const recoveredProducts = await httpJson(`${baseUrl}/products`);
    assert.equal(recoveredProducts.status, 200);

    // S04: bounded pool_contention
    const poolFault = await httpJson<{ active: boolean; mode: string }>(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: {
        mode: 'pool_contention',
        max_concurrent: 1,
        acquire_timeout_ms: 40,
        hold_ms: 120,
        duration_seconds: 30
      }
    });
    assert.equal(poolFault.status, 200);
    assert.equal(poolFault.data.mode, 'pool_contention');

    const [r1, r2] = await Promise.all([
      httpJson<{ products?: unknown[]; error?: string }>(`${baseUrl}/products`),
      httpJson<{ products?: unknown[]; error?: string }>(`${baseUrl}/products`)
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 503]);
    const failedResp = r1.status === 503 ? r1 : r2;
    assert.equal(failedResp.data.error, 'pool_acquire_timeout');

    await httpJson(`${baseUrl}/internal/fault`, { method: 'DELETE' });
    const afterClear = await httpJson<{ active: boolean }>(`${baseUrl}/internal/fault`);
    assert.equal(afterClear.data.active, false);
  });

  it('supports S06 slow_query (pg_sleep) and S07 deadlock (40P01) and lock_wait', async () => {
    const target = DEMO_PRODUCTS[0]!;

    // S06: slow_query via pg_sleep
    const slowOn = await httpJson<{ mode: string }>(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'slow_query', query_delay_seconds: 0.08, duration_seconds: 30 }
    });
    assert.equal(slowOn.status, 200);
    assert.equal(slowOn.data.mode, 'slow_query');

    const t0 = Date.now();
    const productsResp = await httpJson(`${baseUrl}/products`);
    assert.equal(productsResp.status, 200);
    assert.ok(Date.now() - t0 >= 70);

    await httpJson(`${baseUrl}/internal/fault`, { method: 'DELETE' });

    // lock_wait holds row lock with pg_sleep
    const lockOn = await httpJson<{ mode: string }>(`${baseUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'lock_wait', lock_hold_ms: 80, duration_seconds: 30 }
    });
    assert.equal(lockOn.status, 200);
    const t1 = Date.now();
    const lockedReserve = await httpJson(`${baseUrl}/inventory/reserve`, {
      method: 'POST',
      body: { order_ref: 'ord-inv-lock', items: [{ product_id: target.id, quantity: 1 }] }
    });
    assert.equal(lockedReserve.status, 201);
    assert.ok(Date.now() - t1 >= 70);
    await httpJson(`${baseUrl}/internal/fault`, { method: 'DELETE' });

    // S07: deadlock with two concurrent transactions locking in opposite order -> 40P01
    const baseDb = createInMemorySimDb();
    await seedSimulationData(baseDb);
    const lockedByClient = new Map<string, number>();
    let clientSeq = 0;
    const lockOrders: string[][] = [];
    const deadlockDb = {
      query: baseDb.query.bind(baseDb),
      async connect() {
        const cid = ++clientSeq;
        const held: string[] = [];
        const baseClient = await baseDb.connect();
        return {
          async query(text: string, values?: unknown[]) {
            if (text.includes('FOR UPDATE') && values?.[0] && typeof values[0] === 'string') {
              const rowId = values[0];
              held.push(rowId);
              const owner = lockedByClient.get(rowId);
              if (owner !== undefined && owner !== cid) {
                const err = Object.assign(new Error('deadlock detected'), { code: '40P01' });
                throw err;
              }
              lockedByClient.set(rowId, cid);
            }
            return baseClient.query(text, values);
          },
          release() {
            if (held.length > 0) lockOrders.push([...held]);
            for (const rowId of held) {
              if (lockedByClient.get(rowId) === cid) lockedByClient.delete(rowId);
            }
            baseClient.release();
          }
        };
      },
      end: baseDb.end.bind(baseDb)
    };

    const deadlockLogs: string[] = [];
    const dlServer = createInventoryServer({
      db: deadlockDb as never,
      logger: createLogger('sim-inventory', {
        stream: {
          write: (chunk: string) => {
            deadlockLogs.push(chunk);
            return true;
          }
        }
      })
    });
    await new Promise<void>((resolve) => dlServer.listen(0, '127.0.0.1', resolve));
    const dlUrl = `http://127.0.0.1:${(dlServer.address() as AddressInfo).port}`;

    try {
      await httpJson(`${dlUrl}/internal/fault`, {
        method: 'POST',
        body: { mode: 'deadlock', duration_seconds: 30 }
      });
      const res = await httpJson<{ error: string }>(`${dlUrl}/inventory/reserve`, {
        method: 'POST',
        body: {
          order_ref: 'ord-inv-dl',
          items: [
            { product_id: DEMO_PRODUCTS[0]!.id, quantity: 1 },
            { product_id: DEMO_PRODUCTS[1]!.id, quantity: 1 }
          ]
        }
      });
      assert.equal(res.status, 409);
      assert.equal(res.data.error, 'deadlock_detected');
      assert.equal(lockOrders.length, 2);
      assert.notEqual(lockOrders[0]![0], lockOrders[1]![0]);
      assert.ok(deadlockLogs.join('\n').includes('40P01'));
      assert.ok(!/simulated/i.test(deadlockLogs.join('\n')));
    } finally {
      await new Promise<void>((resolve) => dlServer.close(() => resolve()));
    }
  });
});
