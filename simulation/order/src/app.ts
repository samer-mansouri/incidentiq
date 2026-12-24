import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import {
  checkDbReady,
  createServiceServer,
  httpJson,
  HttpError,
  readJsonBody,
  sendJson,
  withTransaction,
  type Logger,
  type SimDb
} from '@incidentiq/sim-shared';

interface CheckoutItemInput {
  product_id: string;
  quantity: number;
}

interface ProductPriceRow {
  id: string;
  price_cents: number;
}

interface OrderRow {
  id: string;
  order_ref: string;
  demo_user_id: string;
  status: 'pending' | 'confirmed' | 'compensated' | 'failed';
  total_cents: number;
  payment_ref: string | null;
  created_at?: string | Date;
  updated_at?: string | Date;
}

interface OrderItemRow {
  id: string;
  order_id: string;
  product_id: string;
  quantity: number;
  unit_price_cents: number;
}

export function createOrderServer(options: {
  db: SimDb;
  logger: Logger;
  inventoryUrl: string;
  paymentUrl: string;
}): http.Server {
  const { db, logger, inventoryUrl, paymentUrl } = options;

  return createServiceServer({
    serviceName: 'sim-order',
    logger,
    readinessCheck: () => checkDbReady(db),
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'POST' && url.pathname === '/orders/checkout') {
        const body = await readJsonBody<{
          demo_user_id?: unknown;
          user_email?: unknown;
          items?: unknown;
          order_ref?: unknown;
          payment_method_token?: unknown;
        }>(req);

        if (!Array.isArray(body.items) || body.items.length === 0) {
          throw new HttpError(400, 'invalid_request', 'items array must be non-empty');
        }

        const items: CheckoutItemInput[] = body.items.map((item) => {
          if (
            typeof item !== 'object' ||
            item === null ||
            typeof (item as CheckoutItemInput).product_id !== 'string' ||
            !Number.isInteger((item as CheckoutItemInput).quantity) ||
            (item as CheckoutItemInput).quantity <= 0
          ) {
            throw new HttpError(400, 'invalid_request', 'Each item needs product_id and positive integer quantity');
          }
          return item as CheckoutItemInput;
        });

        let demoUserId: string | undefined;
        if (typeof body.demo_user_id === 'string' && body.demo_user_id.trim()) {
          const userRes = await db.query<{ id: string }>(
            'SELECT id FROM simulation.demo_users WHERE id = $1',
            [body.demo_user_id.trim()]
          );
          demoUserId = userRes.rows[0]?.id;
        } else if (typeof body.user_email === 'string' && body.user_email.trim()) {
          const userRes = await db.query<{ id: string }>(
            'SELECT id FROM simulation.demo_users WHERE email = $1',
            [body.user_email.trim().toLowerCase()]
          );
          demoUserId = userRes.rows[0]?.id;
        } else {
          throw new HttpError(400, 'invalid_request', 'demo_user_id or user_email is required');
        }

        if (!demoUserId) {
          throw new HttpError(404, 'user_not_found', 'Demo user not found');
        }

        const orderRef =
          typeof body.order_ref === 'string' && body.order_ref.trim()
            ? body.order_ref.trim()
            : `ord_${randomUUID()}`;

        // Compute total and create pending order + order_items
        const pricedItems: Array<{ product_id: string; quantity: number; unit_price_cents: number }> = [];
        let totalCents = 0;

        for (const item of items) {
          const prodRes = await db.query<ProductPriceRow>(
            'SELECT id, price_cents FROM simulation.products WHERE id = $1',
            [item.product_id]
          );
          const product = prodRes.rows[0];
          if (!product) {
            throw new HttpError(404, 'product_not_found', `Product ${item.product_id} not found`);
          }
          pricedItems.push({
            product_id: item.product_id,
            quantity: item.quantity,
            unit_price_cents: product.price_cents
          });
          totalCents += product.price_cents * item.quantity;
        }

        const orderId = await withTransaction(db, async (client) => {
          const orderInsert = await client.query<{ id: string }>(
            `INSERT INTO simulation.orders (order_ref, demo_user_id, status, total_cents)
             VALUES ($1, $2, 'pending', $3)
             RETURNING id`,
            [orderRef, demoUserId, totalCents]
          );
          const id = orderInsert.rows[0]!.id;
          for (const item of pricedItems) {
            await client.query(
              `INSERT INTO simulation.order_items (order_id, product_id, quantity, unit_price_cents)
               VALUES ($1, $2, $3, $4)`,
              [id, item.product_id, item.quantity, item.unit_price_cents]
            );
          }
          return id;
        });

        // Step 1: Reserve inventory
        let reserveOk = false;
        let reserveStatus = 502;
        try {
          const reserveRes = await httpJson(`${inventoryUrl}/inventory/reserve`, {
            method: 'POST',
            body: { order_ref: orderRef, items },
            traceCtx
          });
          reserveOk = reserveRes.ok;
          reserveStatus = reserveRes.status;
        } catch {
          reserveOk = false;
        }

        if (!reserveOk) {
          await db.query(
            `UPDATE simulation.orders SET status = 'failed', updated_at = now() WHERE id = $1`,
            [orderId]
          );
          logger.warn('Order failed during inventory reservation', traceCtx, {
            order_ref: orderRef,
            upstream_status: reserveStatus
          });
          sendJson(
            res,
            reserveStatus >= 400 && reserveStatus < 500 ? reserveStatus : 502,
            { error: 'inventory_reserve_failed', order_ref: orderRef, status: 'failed' },
            traceCtx
          );
          return;
        }

        // Step 2: Authorize payment
        let paymentOk = false;
        let paymentRef: string | null = null;
        let paymentStatus = 502;
        try {
          const paymentRes = await httpJson<{ authorized?: boolean; payment_ref?: string }>(
            `${paymentUrl}/payments/authorize`,
            {
              method: 'POST',
              body: {
                order_ref: orderRef,
                amount_cents: totalCents,
                payment_method_token:
                  typeof body.payment_method_token === 'string'
                    ? body.payment_method_token
                    : 'pm_sim_default'
              },
              traceCtx
            }
          );
          paymentStatus = paymentRes.status;
          if (paymentRes.ok && paymentRes.data?.authorized && paymentRes.data.payment_ref) {
            paymentOk = true;
            paymentRef = paymentRes.data.payment_ref;
          }
        } catch {
          paymentOk = false;
        }

        if (paymentOk && paymentRef) {
          await db.query(
            `UPDATE simulation.orders
             SET status = 'confirmed', payment_ref = $1, updated_at = now()
             WHERE id = $2`,
            [paymentRef, orderId]
          );
          logger.info('Order checkout confirmed', traceCtx, {
            order_ref: orderRef,
            total_cents: totalCents
          });
          sendJson(
            res,
            201,
            {
              order_ref: orderRef,
              status: 'confirmed',
              total_cents: totalCents,
              payment_ref: paymentRef,
              items: pricedItems
            },
            traceCtx
          );
          return;
        }

        // Compensation: release inventory reservation and mark order compensated
        let releaseOk = false;
        try {
          const releaseRes = await httpJson(`${inventoryUrl}/inventory/release`, {
            method: 'POST',
            body: { order_ref: orderRef },
            traceCtx
          });
          releaseOk = releaseRes.ok;
        } catch {
          releaseOk = false;
        }

        await db.query(
          `UPDATE simulation.orders SET status = 'compensated', updated_at = now() WHERE id = $1`,
          [orderId]
        );

        logger.warn('Order payment failed; inventory reservation compensated', traceCtx, {
          order_ref: orderRef,
          payment_status: paymentStatus,
          inventory_released: releaseOk
        });

        sendJson(
          res,
          502,
          {
            error: 'payment_failed_compensated',
            order_ref: orderRef,
            status: 'compensated',
            total_cents: totalCents
          },
          traceCtx
        );
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/orders/')) {
        const orderRef = decodeURIComponent(url.pathname.slice('/orders/'.length)).trim();
        if (!orderRef) {
          throw new HttpError(400, 'invalid_request', 'order_ref is required');
        }

        const orderRes = await db.query<OrderRow>(
          `SELECT id, order_ref, demo_user_id, status, total_cents, payment_ref, created_at, updated_at
           FROM simulation.orders
           WHERE order_ref = $1`,
          [orderRef]
        );
        const order = orderRes.rows[0];
        if (!order) {
          throw new HttpError(404, 'order_not_found', `Order ${orderRef} not found`);
        }

        const itemsRes = await db.query<OrderItemRow>(
          `SELECT id, order_id, product_id, quantity, unit_price_cents
           FROM simulation.order_items
           WHERE order_id = $1`,
          [order.id]
        );

        sendJson(
          res,
          200,
          {
            order: {
              ...order,
              items: itemsRes.rows
            }
          },
          traceCtx
        );
      }
    }
  });
}
