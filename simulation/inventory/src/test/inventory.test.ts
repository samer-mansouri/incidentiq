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
});
