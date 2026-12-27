import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import {
  createInMemorySimDb,
  createLogger,
  createSpanRecorder,
  DEMO_PRODUCTS,
  DEMO_USERS,
  httpJson,
  seedSimulationData,
  type OtlpExportTracesRequest
} from '@incidentiq/sim-shared';
import { createInventoryServer } from '@incidentiq/sim-inventory/dist/app.js';
import { createPaymentServer } from '@incidentiq/sim-payment/dist/app.js';
import { createOrderServer } from '../app.js';

describe('sim-order HTTP integration', () => {
  const db = createInMemorySimDb();
  const silentStream = { write: () => true };

  const invServer = createInventoryServer({
    db,
    logger: createLogger('sim-inventory', { stream: silentStream })
  });
  const payServer = createPaymentServer({
    logger: createLogger('sim-payment', { stream: silentStream })
  });
  let orderServer: ReturnType<typeof createOrderServer>;
  let invUrl = '';
  let payUrl = '';
  let orderUrl = '';

  before(async () => {
    await seedSimulationData(db);
    await new Promise<void>((resolve) => invServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => payServer.listen(0, '127.0.0.1', resolve));
    invUrl = `http://127.0.0.1:${(invServer.address() as AddressInfo).port}`;
    payUrl = `http://127.0.0.1:${(payServer.address() as AddressInfo).port}`;

    orderServer = createOrderServer({
      db,
      logger: createLogger('sim-order', { stream: silentStream }),
      inventoryUrl: invUrl,
      paymentUrl: payUrl
    });
    await new Promise<void>((resolve) => orderServer.listen(0, '127.0.0.1', resolve));
    orderUrl = `http://127.0.0.1:${(orderServer.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => orderServer.close(() => resolve()));
    await new Promise<void>((resolve) => invServer.close(() => resolve()));
    await new Promise<void>((resolve) => payServer.close(() => resolve()));
  });

  it('responds on /health and /ready', async () => {
    const health = await httpJson<{ status: string }>(`${orderUrl}/health`);
    assert.equal(health.status, 200);
    const ready = await httpJson<{ status: string }>(`${orderUrl}/ready`);
    assert.equal(ready.status, 200);
  });

  it('completes checkout successfully and persists confirmed order', async () => {
    const product = DEMO_PRODUCTS[0]!;
    const initialStock = db.state.products.find((p) => p.id === product.id)!.stock_qty;
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

    const checkout = await httpJson<{
      order_ref: string;
      status: string;
      total_cents: number;
      payment_ref: string;
    }>(`${orderUrl}/orders/checkout`, {
      method: 'POST',
      headers: {
        traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
        'x-request-id': 'req-checkout-ok'
      },
      body: {
        demo_user_id: DEMO_USERS[0]!.id,
        items: [{ product_id: product.id, quantity: 2 }]
      }
    });

    assert.equal(checkout.status, 201);
    assert.equal(checkout.data.status, 'confirmed');
    assert.equal(checkout.data.total_cents, product.price_cents * 2);
    assert.ok(checkout.data.payment_ref.startsWith('pay_sim_'));
    assert.ok(checkout.headers.get('traceparent')?.startsWith(`00-${traceId}-`));
    assert.equal(checkout.headers.get('x-request-id'), 'req-checkout-ok');

    assert.equal(db.state.products.find((p) => p.id === product.id)!.stock_qty, initialStock - 2);

    const fetched = await httpJson<{ order: { order_ref: string; status: string; items: unknown[] } }>(
      `${orderUrl}/orders/${checkout.data.order_ref}`
    );
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.order.status, 'confirmed');
    assert.equal(fetched.data.order.items.length, 1);
  });

  it('compensates inventory and marks order compensated when payment fails', async () => {
    const product = DEMO_PRODUCTS[1]!;
    const stockBefore = db.state.products.find((p) => p.id === product.id)!.stock_qty;

    await httpJson(`${payUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'error_503', duration_seconds: 30 }
    });

    const checkout = await httpJson<{ order_ref: string; status: string; error: string }>(
      `${orderUrl}/orders/checkout`,
      {
        method: 'POST',
        body: {
          user_email: DEMO_USERS[1]!.email,
          items: [{ product_id: product.id, quantity: 4 }]
        }
      }
    );

    assert.equal(checkout.status, 502);
    assert.equal(checkout.data.status, 'compensated');
    assert.equal(checkout.data.error, 'payment_failed_compensated');

    // Stock must be restored by compensation
    assert.equal(db.state.products.find((p) => p.id === product.id)!.stock_qty, stockBefore);

    const reservation = db.state.inventoryReservations.find(
      (r) => r.order_ref === checkout.data.order_ref
    );
    assert.equal(reservation?.status, 'released');

    const fetched = await httpJson<{ order: { status: string } }>(
      `${orderUrl}/orders/${checkout.data.order_ref}`
    );
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.order.status, 'compensated');

    await httpJson(`${payUrl}/internal/fault`, { method: 'DELETE' });
  });

  it('supports S03 db_error and S04 bounded pool_contention via /internal/fault', async () => {
    const product = DEMO_PRODUCTS[0]!;

    // S03: db_error on sim-order
    const dbFault = await httpJson<{ active: boolean; mode: string }>(`${orderUrl}/internal/fault`, {
      method: 'POST',
      body: { mode: 'db_error', status_code: 503, duration_seconds: 30 }
    });
    assert.equal(dbFault.status, 200);
    assert.equal(dbFault.data.mode, 'db_error');

    const failedCheckout = await httpJson<{ error: string }>(`${orderUrl}/orders/checkout`, {
      method: 'POST',
      body: {
        demo_user_id: DEMO_USERS[0]!.id,
        items: [{ product_id: product.id, quantity: 1 }]
      }
    });
    assert.equal(failedCheckout.status, 503);
    assert.equal(failedCheckout.data.error, 'db_connection_unavailable');

    await httpJson(`${orderUrl}/internal/fault`, { method: 'DELETE' });

    // Create a valid order for pool_contention lookup test
    const okCheckout = await httpJson<{ order_ref: string }>(`${orderUrl}/orders/checkout`, {
      method: 'POST',
      body: {
        demo_user_id: DEMO_USERS[0]!.id,
        items: [{ product_id: product.id, quantity: 1 }]
      }
    });
    assert.equal(okCheckout.status, 201);

    // S04: bounded pool_contention on sim-order
    await httpJson(`${orderUrl}/internal/fault`, {
      method: 'POST',
      body: {
        mode: 'pool_contention',
        max_concurrent: 1,
        acquire_timeout_ms: 40,
        hold_ms: 120,
        duration_seconds: 30
      }
    });

    const [r1, r2] = await Promise.all([
      httpJson<{ order?: unknown; error?: string }>(
        `${orderUrl}/orders/${okCheckout.data.order_ref}`
      ),
      httpJson<{ order?: unknown; error?: string }>(
        `${orderUrl}/orders/${okCheckout.data.order_ref}`
      )
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 503]);
    const failedResp = r1.status === 503 ? r1 : r2;
    assert.equal(failedResp.data.error, 'pool_acquire_timeout');

    await httpJson(`${orderUrl}/internal/fault`, { method: 'DELETE' });
  });

  it('supports retry_storm with one client span per attempt and the bad_release timeout', async () => {
    const product = DEMO_PRODUCTS[0]!;
    const exported: OtlpExportTracesRequest[] = [];
    const orderRecorder = createSpanRecorder({
      serviceName: 'sim-order',
      maxBatchSize: 100,
      flushIntervalMs: 60_000,
      exporter: async (payload) => {
        exported.push(payload);
      }
    });

    const tracedOrder = createOrderServer({
      db,
      logger: createLogger('sim-order', { stream: silentStream }),
      inventoryUrl: invUrl,
      paymentUrl: payUrl,
      spanRecorder: orderRecorder
    });
    await new Promise<void>((resolve) => tracedOrder.listen(0, '127.0.0.1', resolve));
    const tracedOrderUrl = `http://127.0.0.1:${(tracedOrder.address() as AddressInfo).port}`;

    try {
      // retry_storm against failing payment -> 1 + 3 = 4 client spans to sim-payment
      await httpJson(`${payUrl}/internal/fault`, {
        method: 'POST',
        body: { mode: 'error_503', duration_seconds: 30 }
      });
      await httpJson(`${tracedOrderUrl}/internal/fault`, {
        method: 'POST',
        body: { mode: 'retry_storm', max_retries: 3, duration_seconds: 30 }
      });

      const retryResp = await httpJson<{ status: string }>(`${tracedOrderUrl}/orders/checkout`, {
        method: 'POST',
        body: {
          demo_user_id: DEMO_USERS[0]!.id,
          items: [{ product_id: product.id, quantity: 1 }]
        }
      });
      assert.equal(retryResp.status, 502);
      assert.equal(retryResp.data.status, 'compensated');

      await orderRecorder.flush();
      const paymentClientSpans = exported
        .flatMap((t) => t.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)))
        .filter((s) => s.kind === 3 && s.name === 'POST /payments/authorize');
      assert.equal(paymentClientSpans.length, 4);

      await httpJson(`${payUrl}/internal/fault`, { method: 'DELETE' });

      // bad_release against slow payment (60ms) is aborted almost at once
      await httpJson(`${payUrl}/internal/fault`, {
        method: 'POST',
        body: { mode: 'latency', latency_ms: 60, duration_seconds: 30 }
      });
      await httpJson(`${tracedOrderUrl}/internal/fault`, {
        method: 'POST',
        body: { mode: 'bad_release', duration_seconds: 30 }
      });

      const badRelResp = await httpJson<{ error: string; status: string }>(
        `${tracedOrderUrl}/orders/checkout`,
        {
          method: 'POST',
          body: {
            demo_user_id: DEMO_USERS[0]!.id,
            items: [{ product_id: product.id, quantity: 1 }]
          }
        }
      );
      assert.equal(badRelResp.status, 504);
      assert.equal(badRelResp.data.error, 'payment_timeout_compensated');

      await httpJson(`${tracedOrderUrl}/internal/fault`, { method: 'DELETE' });
      await httpJson(`${payUrl}/internal/fault`, { method: 'DELETE' });
    } finally {
      await new Promise<void>((resolve) => tracedOrder.close(() => resolve()));
    }

    // Also verify RELEASE_CHANNEL=canary activates the defective timeout path
    const canaryOrder = createOrderServer({
      db,
      logger: createLogger('sim-order', { stream: silentStream }),
      inventoryUrl: invUrl,
      paymentUrl: payUrl,
      releaseChannel: 'canary'
    });
    await new Promise<void>((resolve) => canaryOrder.listen(0, '127.0.0.1', resolve));
    const canaryUrl = `http://127.0.0.1:${(canaryOrder.address() as AddressInfo).port}`;
    try {
      await httpJson(`${payUrl}/internal/fault`, {
        method: 'POST',
        body: { mode: 'latency', latency_ms: 60, duration_seconds: 30 }
      });
      const canaryResp = await httpJson<{ error: string }>(`${canaryUrl}/orders/checkout`, {
        method: 'POST',
        body: {
          demo_user_id: DEMO_USERS[0]!.id,
          items: [{ product_id: product.id, quantity: 1 }]
        }
      });
      assert.equal(canaryResp.status, 504);
      assert.equal(canaryResp.data.error, 'payment_timeout_compensated');
      await httpJson(`${payUrl}/internal/fault`, { method: 'DELETE' });
    } finally {
      await new Promise<void>((resolve) => canaryOrder.close(() => resolve()));
    }
  });
});
