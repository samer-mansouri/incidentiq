import type http from 'node:http';
import {
  checkDbReady,
  createServiceServer,
  HttpError,
  readJsonBody,
  sendJson,
  withTransaction,
  type Logger,
  type SimDb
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

export function createInventoryServer(options: { db: SimDb; logger: Logger }): http.Server {
  const { db, logger } = options;

  return createServiceServer({
    serviceName: 'sim-inventory',
    logger,
    readinessCheck: () => checkDbReady(db),
    handler: async ({ req, res, url, traceCtx }) => {
      if (req.method === 'GET' && url.pathname === '/products') {
        const result = await db.query<ProductRow>(
          'SELECT id, sku, name, price_cents, stock_qty, updated_at FROM simulation.products ORDER BY sku ASC'
        );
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
            throw new HttpError(400, 'invalid_request', 'Each item needs product_id and positive integer quantity');
          }
          return item as ReserveItemInput;
        });

        const orderRef = body.order_ref.trim();
        const reservations = await withTransaction(db, async (client) => {
          const created: ReservationRow[] = [];
          for (const item of items) {
            const prodRes = await client.query<ProductRow>(
              'SELECT id, sku, name, price_cents, stock_qty FROM simulation.products WHERE id = $1 FOR UPDATE',
              [item.product_id]
            );
            const product = prodRes.rows[0];
            if (!product) {
              throw new HttpError(404, 'product_not_found', `Product ${item.product_id} not found`);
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

        const releasedCount = await withTransaction(db, async (client) => {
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
        });

        logger.info('Inventory reservation released', traceCtx, {
          order_ref: orderRef,
          released_count: releasedCount
        });
        sendJson(res, 200, { order_ref: orderRef, released_count: releasedCount }, traceCtx);
      }
    }
  });
}
