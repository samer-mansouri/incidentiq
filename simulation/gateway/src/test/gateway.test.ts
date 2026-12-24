import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import {
  createInMemorySimDb,
  createLogger,
  DEMO_PRODUCTS,
  DEMO_USERS,
  httpJson,
  seedSimulationData
} from '@incidentiq/sim-shared';
import { createAuthServer } from '@incidentiq/sim-auth/dist/app.js';
import { createInventoryServer } from '@incidentiq/sim-inventory/dist/app.js';
import { createPaymentServer } from '@incidentiq/sim-payment/dist/app.js';
import { createOrderServer } from '@incidentiq/sim-order/dist/app.js';
import { createGatewayServer } from '../app.js';

describe('sim-gateway 5-service HTTP integration', () => {
  const db = createInMemorySimDb();
  const silentStream = { write: () => true };

  const authServer = createAuthServer({
    db,
    logger: createLogger('sim-auth', { stream: silentStream })
  });
  const invServer = createInventoryServer({
    db,
    logger: createLogger('sim-inventory', { stream: silentStream })
  });
  const payServer = createPaymentServer({
    logger: createLogger('sim-payment', { stream: silentStream })
  });

  let orderServer: ReturnType<typeof createOrderServer>;
  let gatewayServer: ReturnType<typeof createGatewayServer>;
  let gatewayUrl = '';
  let payUrl = '';

  before(async () => {
    await seedSimulationData(db);
    await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => invServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => payServer.listen(0, '127.0.0.1', resolve));

    const authUrl = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`;
    const invUrl = `http://127.0.0.1:${(invServer.address() as AddressInfo).port}`;
    payUrl = `http://127.0.0.1:${(payServer.address() as AddressInfo).port}`;

    orderServer = createOrderServer({
      db,
      logger: createLogger('sim-order', { stream: silentStream }),
      inventoryUrl: invUrl,
      paymentUrl: payUrl
    });
    await new Promise<void>((resolve) => orderServer.listen(0, '127.0.0.1', resolve));
    const orderUrl = `http://127.0.0.1:${(orderServer.address() as AddressInfo).port}`;

    gatewayServer = createGatewayServer({
      logger: createLogger('sim-gateway', { stream: silentStream }),
      authUrl,
      inventoryUrl: invUrl,
      orderUrl
    });
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', resolve));
    gatewayUrl = `http://127.0.0.1:${(gatewayServer.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    await new Promise<void>((resolve) => orderServer.close(() => resolve()));
    await new Promise<void>((resolve) => payServer.close(() => resolve()));
    await new Promise<void>((resolve) => invServer.close(() => resolve()));
    await new Promise<void>((resolve) => authServer.close(() => resolve()));
  });

  it('responds on /health and /ready', async () => {
    const health = await httpJson<{ status: string }>(`${gatewayUrl}/health`);
    assert.equal(health.status, 200);
    const ready = await httpJson<{ status: string }>(`${gatewayUrl}/ready`);
    assert.equal(ready.status, 200);
  });

  it('routes /auth/*, /products, /checkout, and /orders/* with trace propagation', async () => {
    const traceId = '11223344556677889900aabbccddeeff';
    const traceparent = `00-${traceId}-0123456789abcdef-01`;

    const login = await httpJson<{ token: string; user: { id: string } }>(
      `${gatewayUrl}/auth/login`,
      {
        method: 'POST',
        headers: { traceparent, 'x-request-id': 'gw-req-1' },
        body: { email: DEMO_USERS[0]!.email }
      }
    );
    assert.equal(login.status, 200);
    assert.ok(login.headers.get('traceparent')?.startsWith(`00-${traceId}-`));
    assert.equal(login.headers.get('x-request-id'), 'gw-req-1');

    const verify = await httpJson<{ valid: boolean }>(`${gatewayUrl}/auth/verify`, {
      headers: { authorization: `Bearer ${login.data.token}` }
    });
    assert.equal(verify.status, 200);
    assert.equal(verify.data.valid, true);

    const products = await httpJson<{ products: Array<{ id: string }> }>(`${gatewayUrl}/products`);
    assert.equal(products.status, 200);
    assert.equal(products.data.products.length, DEMO_PRODUCTS.length);

    const checkout = await httpJson<{ order_ref: string; status: string }>(
      `${gatewayUrl}/checkout`,
      {
        method: 'POST',
        headers: { traceparent, 'x-request-id': 'gw-req-2' },
        body: {
          demo_user_id: login.data.user.id,
          items: [{ product_id: DEMO_PRODUCTS[2]!.id, quantity: 1 }]
        }
      }
    );
    assert.equal(checkout.status, 201);
    assert.equal(checkout.data.status, 'confirmed');
    assert.ok(checkout.headers.get('traceparent')?.startsWith(`00-${traceId}-`));
    assert.equal(checkout.headers.get('x-request-id'), 'gw-req-2');

    const order = await httpJson<{ order: { status: string } }>(
      `${gatewayUrl}/orders/${checkout.data.order_ref}`
    );
    assert.equal(order.status, 200);
    assert.equal(order.data.order.status, 'confirmed');
  });
});
