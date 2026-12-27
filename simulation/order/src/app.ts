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
  type SimDb,
  type SpanRecorder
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

export type OrderFaultMode =
  | 'none'
  | 'latency'
  | 'db_error'
  | 'pool_contention'
  | 'retry_storm'
  | 'bad_release'
  | 'upstream_timeout';

export interface OrderFaultState {
  mode: OrderFaultMode;
  statusCode: number;
  latencyMs: number;
  maxConcurrent: number;
  acquireTimeoutMs: number;
  holdMs: number;
  maxRetries: number;
  inventoryTimeoutMs: number;
  expiresAtMs: number | null;
}

const DEFAULT_ORDER_FAULT: OrderFaultState = {
  mode: 'none',
  statusCode: 503,
  latencyMs: 0,
  maxConcurrent: 1,
  acquireTimeoutMs: 150,
  holdMs: 200,
  maxRetries: 3,
  inventoryTimeoutMs: 12_000,
  expiresAtMs: null
};

// Defective release constant: seconds value passed to an API expecting milliseconds
// The defective release reads its timeout, given in seconds, as milliseconds. A payment never answers that fast.
const CANARY_PAYMENT_TIMEOUT_MS = 1;
const STABLE_PAYMENT_TIMEOUT_MS = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(Math.trunc(val), min), max);
}

export function createOrderServer(options: {
  db: SimDb;
  logger: Logger;
  inventoryUrl: string;
  paymentUrl: string;
  releaseChannel?: string;
  spanRecorder?: SpanRecorder;
}): http.Server {
  const { db, logger, inventoryUrl, paymentUrl, spanRecorder } = options;
  const releaseChannel = options.releaseChannel ?? process.env.RELEASE_CHANNEL ?? 'stable';

  let faultState: OrderFaultState = { ...DEFAULT_ORDER_FAULT };
  let inFlightPoolCount = 0;
  const poolWaiters: Array<() => void> = [];

  function getActiveFault(): OrderFaultState {
    if (
      faultState.mode !== 'none' &&
      faultState.expiresAtMs !== null &&
      Date.now() > faultState.expiresAtMs
    ) {
      faultState = { ...DEFAULT_ORDER_FAULT };
    }
    return faultState;
  }

  function isBadReleaseActive(state: OrderFaultState): boolean {
    return state.mode === 'bad_release' || releaseChannel === 'canary';
  }

  function formatFaultResponse(state: OrderFaultState) {
    return {
      active: state.mode !== 'none' || releaseChannel === 'canary',
      mode: state.mode,
      release_channel: releaseChannel,
      status_code: state.statusCode,
      latency_ms: state.latencyMs,
      max_concurrent: state.maxConcurrent,
      acquire_timeout_ms: state.acquireTimeoutMs,
      hold_ms: state.holdMs,
      max_retries: state.maxRetries,
      inventory_timeout_ms: state.inventoryTimeoutMs,
      expires_at: state.expiresAtMs ? new Date(state.expiresAtMs).toISOString() : null
    };
  }

  async function withDbFaultGuard<T>(
    traceCtx: Parameters<Logger['info']>[1],
    fn: () => Promise<T>
  ): Promise<T> {
    const active = getActiveFault();
    if (active.mode === 'db_error') {
      logger.warn('Order database connection refused', traceCtx, {
        status_code: active.statusCode,
        dependency: 'database',
        dependency_status: 'unavailable',
        error_code: 'db_connection_unavailable'
      });
      throw new HttpError(
        active.statusCode,
        'db_connection_unavailable',
        'Database connection refused'
      );
    }

    if (active.mode === 'latency' && active.latencyMs > 0) {
      await sleep(active.latencyMs);
    }

    if (active.mode !== 'pool_contention') {
      return fn();
    }

    if (inFlightPoolCount >= active.maxConcurrent) {
      const acquired = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          const idx = poolWaiters.indexOf(onGrant);
          if (idx >= 0) poolWaiters.splice(idx, 1);
          resolve(false);
        }, active.acquireTimeoutMs);

        const onGrant = () => {
          clearTimeout(timer);
          resolve(true);
        };
        poolWaiters.push(onGrant);
      });

      if (!acquired) {
        logger.warn('Database connection pool exhausted: acquire timeout', traceCtx, {
          status_code: active.statusCode,
          dependency: 'database',
          dependency_status: 'degraded',
          error_code: 'pool_acquire_timeout',
          max_concurrent: active.maxConcurrent,
          acquire_timeout_ms: active.acquireTimeoutMs
        });
        throw new HttpError(
          active.statusCode,
          'pool_acquire_timeout',
          'Database connection pool exhausted: acquire timeout'
        );
      }
    } else {
      inFlightPoolCount += 1;
    }

    try {
      if (active.holdMs > 0) {
        await sleep(active.holdMs);
      }
      return await fn();
    } finally {
      const next = poolWaiters.shift();
      if (next) {
        next();
      } else {
        inFlightPoolCount = Math.max(0, inFlightPoolCount - 1);
      }
    }
  }

  return createServiceServer({
    serviceName: 'sim-order',
    logger,
    spanRecorder,
    readinessCheck: () => checkDbReady(db),
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'GET' && url.pathname === '/internal/fault') {
        sendJson(res, 200, formatFaultResponse(getActiveFault()), traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/internal/fault') {
        const body = await readJsonBody<{
          mode?: unknown;
          status_code?: unknown;
          latency_ms?: unknown;
          max_concurrent?: unknown;
          acquire_timeout_ms?: unknown;
          hold_ms?: unknown;
          max_retries?: unknown;
          inventory_timeout_ms?: unknown;
          duration_seconds?: unknown;
        }>(req);

        const rawMode = body.mode === 'pool_exhaustion' ? 'pool_contention' : body.mode;
        if (
          rawMode !== 'none' &&
          rawMode !== 'latency' &&
          rawMode !== 'db_error' &&
          rawMode !== 'pool_contention' &&
          rawMode !== 'retry_storm' &&
          rawMode !== 'bad_release' &&
          rawMode !== 'upstream_timeout'
        ) {
          throw new HttpError(
            400,
            'invalid_request',
            'mode must be none, latency, db_error, pool_contention, retry_storm, bad_release, or upstream_timeout'
          );
        }

        const durationSeconds = clampInt(body.duration_seconds, 60, 1, 300);
        const statusCode = clampInt(body.status_code, 503, 500, 599);
        const latencyMs = clampInt(body.latency_ms, 500, 0, 10_000);
        const maxConcurrent = clampInt(body.max_concurrent, 1, 1, 20);
        const acquireTimeoutMs = clampInt(body.acquire_timeout_ms, 150, 10, 5000);
        const holdMs = clampInt(body.hold_ms, 200, 0, 5000);
        const maxRetries = clampInt(body.max_retries, 3, 1, 10);
        const inventoryTimeoutMs = clampInt(body.inventory_timeout_ms, 500, 10, 12_000);

        faultState =
          rawMode === 'none'
            ? { ...DEFAULT_ORDER_FAULT }
            : {
                mode: rawMode,
                statusCode,
                latencyMs,
                maxConcurrent,
                acquireTimeoutMs,
                holdMs,
                maxRetries,
                inventoryTimeoutMs,
                expiresAtMs: Date.now() + durationSeconds * 1000
              };

        logger.info('Order service configuration updated', traceCtx, {
          active: faultState.mode !== 'none'
        });

        sendJson(res, 200, formatFaultResponse(faultState), traceCtx);
        return;
      }

      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        faultState = { ...DEFAULT_ORDER_FAULT };
        logger.info('Order service configuration reset', traceCtx, { active: false });
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
        return;
      }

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
            throw new HttpError(
              400,
              'invalid_request',
              'Each item needs product_id and positive integer quantity'
            );
          }
          return item as CheckoutItemInput;
        });

        const orderRef =
          typeof body.order_ref === 'string' && body.order_ref.trim()
            ? body.order_ref.trim()
            : `ord_${randomUUID()}`;

        const { pricedItems, totalCents, orderId } = await withDbFaultGuard(traceCtx, async () => {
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

          const computedItems: Array<{ product_id: string; quantity: number; unit_price_cents: number }> = [];
          let computedTotal = 0;

          for (const item of items) {
            const prodRes = await db.query<ProductPriceRow>(
              'SELECT id, price_cents FROM simulation.products WHERE id = $1',
              [item.product_id]
            );
            const product = prodRes.rows[0];
            if (!product) {
              throw new HttpError(404, 'product_not_found', `Product ${item.product_id} not found`);
            }
            computedItems.push({
              product_id: item.product_id,
              quantity: item.quantity,
              unit_price_cents: product.price_cents
            });
            computedTotal += product.price_cents * item.quantity;
          }

          const createdOrderId = await withTransaction(db, async (client) => {
            const orderInsert = await client.query<{ id: string }>(
              `INSERT INTO simulation.orders (order_ref, demo_user_id, status, total_cents)
               VALUES ($1, $2, 'pending', $3)
               RETURNING id`,
              [orderRef, demoUserId, computedTotal]
            );
            const id = orderInsert.rows[0]!.id;
            for (const item of computedItems) {
              await client.query(
                `INSERT INTO simulation.order_items (order_id, product_id, quantity, unit_price_cents)
                 VALUES ($1, $2, $3, $4)`,
                [id, item.product_id, item.quantity, item.unit_price_cents]
              );
            }
            return id;
          });

          return { pricedItems: computedItems, totalCents: computedTotal, orderId: createdOrderId };
        });

        const activeFault = getActiveFault();
        const inventoryTimeoutMs =
          activeFault.mode === 'upstream_timeout' ? activeFault.inventoryTimeoutMs : 12_000;

        // Step 1: Reserve inventory
        let reserveOk = false;
        let reserveStatus = 502;
        let reserveTimedOut = false;
        try {
          const reserveRes = await httpJson(`${inventoryUrl}/inventory/reserve`, {
            method: 'POST',
            body: { order_ref: orderRef, items },
            traceCtx,
            peerService: 'sim-inventory',
            spanRecorder,
            timeoutMs: inventoryTimeoutMs
          });
          reserveOk = reserveRes.ok;
          reserveStatus = reserveRes.status;
        } catch (err) {
          reserveOk = false;
          if (err instanceof Error && err.name === 'AbortError') {
            reserveTimedOut = true;
            reserveStatus = 504;
          }
        }

        if (!reserveOk) {
          await db.query(
            `UPDATE simulation.orders SET status = 'failed', updated_at = now() WHERE id = $1`,
            [orderId]
          );
          logger.warn(
            reserveTimedOut
              ? 'Order failed: inventory reservation timed out'
              : 'Order failed during inventory reservation',
            traceCtx,
            {
              order_ref: orderRef,
              upstream_status: reserveStatus,
              dependency: 'sim-inventory',
              ...(reserveTimedOut
                ? { error_code: 'ABORT_ERR', timeout_ms: inventoryTimeoutMs }
                : {})
            }
          );
          sendJson(
            res,
            reserveTimedOut
              ? 504
              : reserveStatus >= 400 && reserveStatus < 500
                ? reserveStatus
                : 502,
            {
              error: reserveTimedOut ? 'inventory_timeout' : 'inventory_reserve_failed',
              order_ref: orderRef,
              status: 'failed'
            },
            traceCtx
          );
          return;
        }

        // Step 2: Authorize payment (with optional retry_storm and canary defective timeout)
        const badRelease = isBadReleaseActive(activeFault);
        const paymentTimeoutMs = badRelease
          ? CANARY_PAYMENT_TIMEOUT_MS
          : STABLE_PAYMENT_TIMEOUT_MS;
        const maxAttempts =
          activeFault.mode === 'retry_storm' ? 1 + activeFault.maxRetries : 1;

        let paymentOk = false;
        let paymentRef: string | null = null;
        let paymentStatus = 502;
        let paymentTimedOut = false;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          paymentTimedOut = false;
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
                traceCtx,
                peerService: 'sim-payment',
                spanRecorder,
                timeoutMs: paymentTimeoutMs
              }
            );
            paymentStatus = paymentRes.status;
            if (paymentRes.ok && paymentRes.data?.authorized && paymentRes.data.payment_ref) {
              paymentOk = true;
              paymentRef = paymentRes.data.payment_ref;
              break;
            }
          } catch (err) {
            paymentOk = false;
            paymentStatus = 502;
            if (err instanceof Error && err.name === 'AbortError') {
              paymentTimedOut = true;
              paymentStatus = 504;
              logger.error('Payment authorization request timed out', traceCtx, {
                order_ref: orderRef,
                timeout_ms: paymentTimeoutMs,
                error_code: 'ABORT_ERR',
                release_channel: badRelease ? 'canary' : releaseChannel
              });
            }
          }

          if (attempt < maxAttempts) {
            logger.warn('Payment authorization attempt failed; retrying', traceCtx, {
              order_ref: orderRef,
              attempt,
              max_attempts: maxAttempts,
              upstream_status: paymentStatus
            });
          }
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
            traceCtx,
            peerService: 'sim-inventory',
            spanRecorder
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
          payment_timed_out: paymentTimedOut,
          inventory_released: releaseOk
        });

        sendJson(
          res,
          paymentTimedOut ? 504 : 502,
          {
            error: paymentTimedOut ? 'payment_timeout_compensated' : 'payment_failed_compensated',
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

        const { order, items } = await withDbFaultGuard(traceCtx, async () => {
          const orderRes = await db.query<OrderRow>(
            `SELECT id, order_ref, demo_user_id, status, total_cents, payment_ref, created_at, updated_at
             FROM simulation.orders
             WHERE order_ref = $1`,
            [orderRef]
          );
          const foundOrder = orderRes.rows[0];
          if (!foundOrder) {
            throw new HttpError(404, 'order_not_found', `Order ${orderRef} not found`);
          }

          const itemsRes = await db.query<OrderItemRow>(
            `SELECT id, order_id, product_id, quantity, unit_price_cents
             FROM simulation.order_items
             WHERE order_id = $1`,
            [foundOrder.id]
          );

          return { order: foundOrder, items: itemsRes.rows };
        });

        sendJson(
          res,
          200,
          {
            order: {
              ...order,
              items
            }
          },
          traceCtx
        );
      }
    }
  });
}
