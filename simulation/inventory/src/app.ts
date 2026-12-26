import type http from 'node:http';
import {
  checkDbReady,
  createServiceServer,
  HttpError,
  readJsonBody,
  sendJson,
  withTransaction,
  type Logger,
  type SimDb,
  type SpanRecorder
} from '@incidentiq/sim-shared';

export interface ProductRow {
  id: string;
  sku: string;
  name: string;
  price_cents: number;
  stock_qty: number;
  updated_at?: string | Date;
}

export interface ReservationRow {
  id: string;
  order_ref: string;
  product_id: string;
  quantity: number;
  status: 'reserved' | 'committed' | 'released';
}

interface ReserveItemInput {
  product_id: string;
  quantity: number;
}

export type InventoryFaultMode =
  | 'none'
  | 'latency'
  | 'db_error'
  | 'pool_contention'
  | 'slow_query'
  | 'deadlock'
  | 'lock_wait';

export interface InventoryFaultState {
  mode: InventoryFaultMode;
  statusCode: number;
  latencyMs: number;
  maxConcurrent: number;
  acquireTimeoutMs: number;
  holdMs: number;
  queryDelaySeconds: number;
  lockHoldMs: number;
  expiresAtMs: number | null;
}

const DEFAULT_FAULT_STATE: InventoryFaultState = {
  mode: 'none',
  statusCode: 503,
  latencyMs: 0,
  maxConcurrent: 1,
  acquireTimeoutMs: 150,
  holdMs: 200,
  queryDelaySeconds: 2,
  lockHoldMs: 1500,
  expiresAtMs: null
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(Math.trunc(val), min), max);
}

function clampFloat(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(val, min), max);
}

function getPgErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

export function createInventoryServer(options: {
  db: SimDb;
  logger: Logger;
  spanRecorder?: SpanRecorder;
}): http.Server {
  const { db, logger, spanRecorder } = options;

  let faultState: InventoryFaultState = { ...DEFAULT_FAULT_STATE };
  let inFlightPoolCount = 0;
  const poolWaiters: Array<() => void> = [];

  function getActiveFault(): InventoryFaultState {
    if (
      faultState.mode !== 'none' &&
      faultState.expiresAtMs !== null &&
      Date.now() > faultState.expiresAtMs
    ) {
      faultState = { ...DEFAULT_FAULT_STATE };
    }
    return faultState;
  }

  function formatFaultResponse(state: InventoryFaultState) {
    return {
      active: state.mode !== 'none',
      mode: state.mode,
      status_code: state.statusCode,
      latency_ms: state.latencyMs,
      max_concurrent: state.maxConcurrent,
      acquire_timeout_ms: state.acquireTimeoutMs,
      hold_ms: state.holdMs,
      query_delay_seconds: state.queryDelaySeconds,
      lock_hold_ms: state.lockHoldMs,
      expires_at: state.expiresAtMs ? new Date(state.expiresAtMs).toISOString() : null
    };
  }

  async function triggerOppositeOrderDeadlock(
    productA: string,
    productB: string
  ): Promise<void> {
    let lockedCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const barrierTimeout = setTimeout(() => releaseBarrier(), 500);
    barrierTimeout.unref();

    const waitAtBarrier = async () => {
      lockedCount += 1;
      if (lockedCount >= 2) {
        releaseBarrier();
      }
      await barrier;
    };

    const runTx = (firstId: string, secondId: string) =>
      withTransaction(db, async (client) => {
        await client.query(
          'SELECT id FROM simulation.products WHERE id = $1 FOR UPDATE',
          [firstId]
        );
        await waitAtBarrier();
        await client.query(
          'SELECT id FROM simulation.products WHERE id = $1 FOR UPDATE',
          [secondId]
        );
      });

    try {
      const results = await Promise.allSettled([
        runTx(productA, productB),
        runTx(productB, productA)
      ]);
      for (const r of results) {
        if (r.status === 'rejected') {
          throw r.reason;
        }
      }
    } finally {
      clearTimeout(barrierTimeout);
      releaseBarrier();
    }
  }

  async function withDbFaultGuard<T>(
    traceCtx: Parameters<Logger['info']>[1],
    fn: () => Promise<T>
  ): Promise<T> {
    const active = getActiveFault();
    if (active.mode === 'db_error') {
      logger.warn('Inventory database connection refused', traceCtx, {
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

    if (active.mode !== 'pool_contention') {
      try {
        return await fn();
      } catch (err) {
        const code = getPgErrorCode(err);
        if (code === '40P01') {
          logger.error('Inventory database deadlock detected', traceCtx, {
            dependency: 'database',
            dependency_status: 'degraded',
            error_code: '40P01'
          });
          throw new HttpError(409, 'deadlock_detected', 'Database transaction deadlock detected');
        }
        if (code === '55P03') {
          logger.warn('Inventory database lock wait timeout', traceCtx, {
            dependency: 'database',
            dependency_status: 'degraded',
            error_code: '55P03'
          });
          throw new HttpError(503, 'lock_wait_timeout', 'Database lock wait timeout');
        }
        throw err;
      }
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
    serviceName: 'sim-inventory',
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
          query_delay_seconds?: unknown;
          lock_hold_ms?: unknown;
          duration_seconds?: unknown;
        }>(req);

        const rawMode = body.mode === 'pool_exhaustion' ? 'pool_contention' : body.mode;
        if (
          rawMode !== 'none' &&
          rawMode !== 'latency' &&
          rawMode !== 'db_error' &&
          rawMode !== 'pool_contention' &&
          rawMode !== 'slow_query' &&
          rawMode !== 'deadlock' &&
          rawMode !== 'lock_wait'
        ) {
          throw new HttpError(
            400,
            'invalid_request',
            'mode must be none, latency, db_error, pool_contention, slow_query, deadlock, or lock_wait'
          );
        }

        const durationSeconds = clampInt(body.duration_seconds, 60, 1, 300);
        const statusCode = clampInt(body.status_code, 503, 500, 599);
        const latencyMs = clampInt(body.latency_ms, 1500, 0, 10_000);
        const maxConcurrent = clampInt(body.max_concurrent, 1, 1, 20);
        const acquireTimeoutMs = clampInt(body.acquire_timeout_ms, 150, 10, 5000);
        const holdMs = clampInt(body.hold_ms, 200, 0, 5000);
        const queryDelaySeconds =
          typeof body.query_delay_seconds === 'number'
            ? clampFloat(body.query_delay_seconds, 2, 0.05, 5)
            : clampFloat(
                typeof body.latency_ms === 'number' ? body.latency_ms / 1000 : undefined,
                2,
                0.05,
                5
              );
        const lockHoldMs = clampInt(body.lock_hold_ms, 1500, 50, 4500);

        faultState =
          rawMode === 'none'
            ? { ...DEFAULT_FAULT_STATE }
            : {
                mode: rawMode,
                statusCode,
                latencyMs,
                maxConcurrent,
                acquireTimeoutMs,
                holdMs,
                queryDelaySeconds,
                lockHoldMs,
                expiresAtMs: Date.now() + durationSeconds * 1000
              };

        logger.info('Inventory service configuration updated', traceCtx, {
          active: faultState.mode !== 'none'
        });

        sendJson(res, 200, formatFaultResponse(faultState), traceCtx);
        return;
      }

      if (req.method === 'DELETE' && url.pathname === '/internal/fault') {
        faultState = { ...DEFAULT_FAULT_STATE };
        logger.info('Inventory service configuration reset', traceCtx, { active: false });
        sendJson(res, 200, { active: false, mode: 'none' }, traceCtx);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/products') {
        const activeFault = getActiveFault();
        const result = await withDbFaultGuard(traceCtx, async () => {
          if (activeFault.mode === 'slow_query') {
            const started = Date.now();
            await withTransaction(db, async (client) => {
              await client.query('SELECT pg_sleep($1)', [activeFault.queryDelaySeconds]);
            });
            logger.warn('Slow inventory database query', traceCtx, {
              duration_ms: Date.now() - started,
              db_operation: 'SELECT'
            });
          }
          return db.query<ProductRow>(
            'SELECT id, sku, name, price_cents, stock_qty, updated_at FROM simulation.products ORDER BY sku ASC'
          );
        });
        sendJson(res, 200, { products: result.rows }, traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/inventory/reserve') {
        const body = await readJsonBody<{ order_ref?: unknown; items?: unknown }>(req);
        if (typeof body.order_ref !== 'string' || body.order_ref.trim().length === 0) {
          throw new HttpError(400, 'invalid_request', 'order_ref is required');
        }
        if (!Array.isArray(body.items) || body.items.length === 0) {
          throw new HttpError(400, 'invalid_request', 'items array must be non-empty');
        }
        const items: ReserveItemInput[] = body.items.map((item) => {
          if (
            typeof item !== 'object' ||
            item === null ||
            typeof (item as ReserveItemInput).product_id !== 'string' ||
            !Number.isInteger((item as ReserveItemInput).quantity) ||
            (item as ReserveItemInput).quantity <= 0
          ) {
            throw new HttpError(
              400,
              'invalid_request',
              'Each item needs product_id and positive integer quantity'
            );
          }
          return item as ReserveItemInput;
        });

        const activeFault = getActiveFault();
        if (activeFault.mode === 'latency' && activeFault.latencyMs > 0) {
          await sleep(activeFault.latencyMs);
        }

        const orderRef = body.order_ref.trim();
        const orderedItems = [...items].sort((a, b) => a.product_id.localeCompare(b.product_id));
        const reservations = await withDbFaultGuard(traceCtx, async () => {
          if (activeFault.mode === 'deadlock') {
            const productsRes = await db.query<ProductRow>(
              'SELECT id, sku, name, price_cents, stock_qty, updated_at FROM simulation.products ORDER BY sku ASC'
            );
            const idA = orderedItems[0]?.product_id ?? productsRes.rows[0]?.id;
            const idB =
              orderedItems[1]?.product_id ??
              productsRes.rows.find((p) => p.id !== idA)?.id;
            if (idA && idB && idA !== idB) {
              await triggerOppositeOrderDeadlock(idA, idB);
            }
          }

          return withTransaction(db, async (client) => {
            if (activeFault.mode === 'slow_query') {
              const started = Date.now();
              await client.query('SELECT pg_sleep($1)', [activeFault.queryDelaySeconds]);
              logger.warn('Slow inventory database query', traceCtx, {
                duration_ms: Date.now() - started,
                db_operation: 'SELECT'
              });
            }

            const created: ReservationRow[] = [];
            for (const item of orderedItems) {
              const prodRes = await client.query<ProductRow>(
                'SELECT id, sku, name, price_cents, stock_qty FROM simulation.products WHERE id = $1 FOR UPDATE',
                [item.product_id]
              );
              const product = prodRes.rows[0];
              if (!product) {
                throw new HttpError(404, 'product_not_found', `Product ${item.product_id} not found`);
              }

              if (activeFault.mode === 'lock_wait') {
                const holdSec = activeFault.lockHoldMs / 1000;
                logger.warn('Holding inventory row lock during reservation', traceCtx, {
                  product_id: product.id,
                  lock_hold_ms: activeFault.lockHoldMs
                });
                await client.query('SELECT pg_sleep($1)', [holdSec]);
              }

              if (product.stock_qty < item.quantity) {
                throw new HttpError(
                  409,
                  'insufficient_stock',
                  `Insufficient stock for product ${product.sku}`
                );
              }

              await client.query(
                'UPDATE simulation.products SET stock_qty = stock_qty - $1, updated_at = now() WHERE id = $2',
                [item.quantity, item.product_id]
              );

              const resInsert = await client.query<ReservationRow>(
                `INSERT INTO simulation.inventory_reservations (order_ref, product_id, quantity, status)
                 VALUES ($1, $2, $3, 'reserved')
                 RETURNING id, order_ref, product_id, quantity, status`,
                [orderRef, item.product_id, item.quantity]
              );
              if (resInsert.rows[0]) {
                created.push(resInsert.rows[0]);
              }
            }
            return created;
          });
        });

        logger.info('Inventory reserved', traceCtx, {
          order_ref: orderRef,
          item_count: reservations.length
        });
        sendJson(res, 201, { order_ref: orderRef, reservations }, traceCtx);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/inventory/release') {
        const body = await readJsonBody<{ order_ref?: unknown }>(req);
        if (typeof body.order_ref !== 'string' || body.order_ref.trim().length === 0) {
          throw new HttpError(400, 'invalid_request', 'order_ref is required');
        }
        const orderRef = body.order_ref.trim();

        const releasedCount = await withDbFaultGuard(traceCtx, () =>
          withTransaction(db, async (client) => {
            const reservedRes = await client.query<ReservationRow>(
              `SELECT id, order_ref, product_id, quantity, status
               FROM simulation.inventory_reservations
               WHERE order_ref = $1 AND status = 'reserved'
               FOR UPDATE`,
              [orderRef]
            );

            for (const row of reservedRes.rows) {
              await client.query(
                'UPDATE simulation.products SET stock_qty = stock_qty + $1, updated_at = now() WHERE id = $2',
                [row.quantity, row.product_id]
              );
              await client.query(
                `UPDATE simulation.inventory_reservations
                 SET status = 'released', updated_at = now()
                 WHERE id = $1`,
                [row.id]
              );
            }
            return reservedRes.rows.length;
          })
        );

        logger.info('Inventory reservation released', traceCtx, {
          order_ref: orderRef,
          released_count: releasedCount
        });
        sendJson(res, 200, { order_ref: orderRef, released_count: releasedCount }, traceCtx);
      }
    }
  });
}
