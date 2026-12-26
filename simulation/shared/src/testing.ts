import { randomUUID } from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';
import { wrapSimDbWithSpans, type SimDb, type SimDbClient } from './db.js';

export interface InMemorySimState {
  demoUsers: Array<{ id: string; email: string; display_name: string }>;
  demoSessions: Array<{ id: string; demo_user_id: string; token_hash: string; expires_at: string }>;
  products: Array<{
    id: string;
    sku: string;
    name: string;
    price_cents: number;
    stock_qty: number;
    updated_at: string;
  }>;
  inventoryReservations: Array<{
    id: string;
    order_ref: string;
    product_id: string;
    quantity: number;
    status: 'reserved' | 'committed' | 'released';
  }>;
  orders: Array<{
    id: string;
    order_ref: string;
    demo_user_id: string;
    status: 'pending' | 'confirmed' | 'compensated' | 'failed';
    total_cents: number;
    payment_ref: string | null;
    created_at: string;
    updated_at: string;
  }>;
  orderItems: Array<{
    id: string;
    order_id: string;
    product_id: string;
    quantity: number;
    unit_price_cents: number;
  }>;
}

function makeResult<R extends QueryResultRow>(rows: R[], rowCount = rows.length): QueryResult<R> {
  return { rows, rowCount, command: 'SELECT', oid: 0, fields: [] };
}

export function createInMemorySimDb(): SimDb & { state: InMemorySimState } {
  let state: InMemorySimState = {
    demoUsers: [],
    demoSessions: [],
    products: [],
    inventoryReservations: [],
    orders: [],
    orderItems: []
  };
  let snapshot: InMemorySimState | null = null;

  const runQuery = async <R extends QueryResultRow = QueryResultRow>(
    text: string,
    values: unknown[] = []
  ): Promise<QueryResult<R>> => {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (sql === 'SELECT 1') {
      return makeResult([{ ok: 1 } as unknown as R]);
    }
    if (sql === 'SELECT pg_sleep($1)') {
      const seconds = Number(values[0] ?? 0);
      if (Number.isFinite(seconds) && seconds > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(seconds * 1000, 10_000)));
      }
      return makeResult([{ pg_sleep: '' } as unknown as R]);
    }
    if (sql === 'BEGIN') {
      snapshot = structuredClone(state);
      return makeResult([]);
    }
    if (sql === 'COMMIT') {
      snapshot = null;
      return makeResult([]);
    }
    if (sql === 'ROLLBACK') {
      if (snapshot) {
        state = snapshot;
        snapshot = null;
      }
      return makeResult([]);
    }

    if (sql.startsWith('INSERT INTO simulation.demo_users')) {
      const [id, email, display_name] = values as [string, string, string];
      if (!state.demoUsers.some((u) => u.email === email)) {
        state.demoUsers.push({ id, email, display_name });
        return makeResult([], 1);
      }
      return makeResult([], 0);
    }

    if (sql.startsWith('INSERT INTO simulation.products')) {
      const [id, sku, name, price_cents, stock_qty] = values as [
        string,
        string,
        string,
        number,
        number
      ];
      if (!state.products.some((p) => p.sku === sku)) {
        state.products.push({
          id,
          sku,
          name,
          price_cents,
          stock_qty,
          updated_at: new Date().toISOString()
        });
        return makeResult([], 1);
      }
      return makeResult([], 0);
    }

    if (sql.startsWith('SELECT id, email, display_name FROM simulation.demo_users WHERE email = $1')) {
      const [email] = values as [string];
      const rows = state.demoUsers.filter((u) => u.email === email);
      return makeResult(rows as unknown as R[]);
    }

    if (sql.startsWith('SELECT id FROM simulation.demo_users WHERE id = $1')) {
      const [id] = values as [string];
      const rows = state.demoUsers.filter((u) => u.id === id).map((u) => ({ id: u.id }));
      return makeResult(rows as unknown as R[]);
    }

    if (sql.startsWith('SELECT id FROM simulation.demo_users WHERE email = $1')) {
      const [email] = values as [string];
      const rows = state.demoUsers.filter((u) => u.email === email).map((u) => ({ id: u.id }));
      return makeResult(rows as unknown as R[]);
    }

    if (sql.startsWith('INSERT INTO simulation.demo_sessions')) {
      const [demo_user_id, token_hash, expires_at] = values as [string, string, string];
      state.demoSessions.push({ id: randomUUID(), demo_user_id, token_hash, expires_at });
      return makeResult([], 1);
    }

    if (sql.includes('FROM simulation.demo_sessions s JOIN simulation.demo_users u')) {
      const [token_hash] = values as [string];
      const now = Date.now();
      const session = state.demoSessions.find(
        (s) => s.token_hash === token_hash && new Date(s.expires_at).getTime() > now
      );
      if (!session) return makeResult([]);
      const user = state.demoUsers.find((u) => u.id === session.demo_user_id);
      if (!user) return makeResult([]);
      return makeResult([
        {
          expires_at: session.expires_at,
          id: user.id,
          email: user.email,
          display_name: user.display_name
        } as unknown as R
      ]);
    }

    if (sql.startsWith('SELECT id, sku, name, price_cents, stock_qty, updated_at FROM simulation.products')) {
      const rows = [...state.products].sort((a, b) => a.sku.localeCompare(b.sku));
      return makeResult(rows as unknown as R[]);
    }

    if (sql.startsWith('SELECT id, sku, name, price_cents, stock_qty FROM simulation.products WHERE id = $1')) {
      const [id] = values as [string];
      const rows = state.products.filter((p) => p.id === id);
      return makeResult(rows as unknown as R[]);
    }

    if (sql.startsWith('SELECT id FROM simulation.products WHERE id = $1')) {
      const [id] = values as [string];
      const rows = state.products.filter((p) => p.id === id).map((p) => ({ id: p.id }));
      return makeResult(rows as unknown as R[]);
    }

    if (sql.startsWith('SELECT id, price_cents FROM simulation.products WHERE id = $1')) {
      const [id] = values as [string];
      const rows = state.products
        .filter((p) => p.id === id)
        .map((p) => ({ id: p.id, price_cents: p.price_cents }));
      return makeResult(rows as unknown as R[]);
    }

    if (sql.startsWith('UPDATE simulation.products SET stock_qty = stock_qty - $1')) {
      const [qty, id] = values as [number, string];
      const p = state.products.find((prod) => prod.id === id);
      if (p) {
        p.stock_qty -= qty;
        p.updated_at = new Date().toISOString();
      }
      return makeResult([], p ? 1 : 0);
    }

    if (sql.startsWith('UPDATE simulation.products SET stock_qty = stock_qty + $1')) {
      const [qty, id] = values as [number, string];
      const p = state.products.find((prod) => prod.id === id);
      if (p) {
        p.stock_qty += qty;
        p.updated_at = new Date().toISOString();
      }
      return makeResult([], p ? 1 : 0);
    }

    if (sql.startsWith('INSERT INTO simulation.inventory_reservations')) {
      const [order_ref, product_id, quantity] = values as [string, string, number];
      const row = {
        id: randomUUID(),
        order_ref,
        product_id,
        quantity,
        status: 'reserved' as const
      };
      state.inventoryReservations.push(row);
      return makeResult([row as unknown as R], 1);
    }

    if (sql.includes('FROM simulation.inventory_reservations WHERE order_ref = $1')) {
      const [order_ref] = values as [string];
      const rows = state.inventoryReservations.filter(
        (r) => r.order_ref === order_ref && r.status === 'reserved'
      );
      return makeResult(rows as unknown as R[]);
    }

    if (sql.startsWith("UPDATE simulation.inventory_reservations SET status = 'released'")) {
      const [id] = values as [string];
      const r = state.inventoryReservations.find((res) => res.id === id);
      if (r) r.status = 'released';
      return makeResult([], r ? 1 : 0);
    }

    if (sql.startsWith('INSERT INTO simulation.orders')) {
      const [order_ref, demo_user_id, total_cents] = values as [string, string, number];
      const now = new Date().toISOString();
      const row = {
        id: randomUUID(),
        order_ref,
        demo_user_id,
        status: 'pending' as const,
        total_cents,
        payment_ref: null,
        created_at: now,
        updated_at: now
      };
      state.orders.push(row);
      return makeResult([{ id: row.id } as unknown as R], 1);
    }

    if (sql.startsWith('INSERT INTO simulation.order_items')) {
      const [order_id, product_id, quantity, unit_price_cents] = values as [
        string,
        string,
        number,
        number
      ];
      state.orderItems.push({
        id: randomUUID(),
        order_id,
        product_id,
        quantity,
        unit_price_cents
      });
      return makeResult([], 1);
    }

    if (sql.startsWith("UPDATE simulation.orders SET status = 'failed'")) {
      const [id] = values as [string];
      const o = state.orders.find((ord) => ord.id === id);
      if (o) {
        o.status = 'failed';
        o.updated_at = new Date().toISOString();
      }
      return makeResult([], o ? 1 : 0);
    }

    if (sql.startsWith("UPDATE simulation.orders SET status = 'confirmed'")) {
      const [payment_ref, id] = values as [string, string];
      const o = state.orders.find((ord) => ord.id === id);
      if (o) {
        o.status = 'confirmed';
        o.payment_ref = payment_ref;
        o.updated_at = new Date().toISOString();
      }
      return makeResult([], o ? 1 : 0);
    }

    if (sql.startsWith("UPDATE simulation.orders SET status = 'compensated'")) {
      const [id] = values as [string];
      const o = state.orders.find((ord) => ord.id === id);
      if (o) {
        o.status = 'compensated';
        o.updated_at = new Date().toISOString();
      }
      return makeResult([], o ? 1 : 0);
    }

    if (sql.includes('FROM simulation.orders WHERE order_ref = $1')) {
      const [order_ref] = values as [string];
      const rows = state.orders.filter((o) => o.order_ref === order_ref);
      return makeResult(rows as unknown as R[]);
    }

    if (sql.includes('FROM simulation.order_items WHERE order_id = $1')) {
      const [order_id] = values as [string];
      const rows = state.orderItems.filter((i) => i.order_id === order_id);
      return makeResult(rows as unknown as R[]);
    }

    throw new Error(`Unsupported in-memory query: ${sql}`);
  };

  const baseDb: SimDb = {
    query: runQuery,
    async connect(): Promise<SimDbClient> {
      return {
        query: runQuery,
        release() {
          // no-op
        }
      };
    },
    async end() {
      // no-op
    }
  };
  const wrapped = wrapSimDbWithSpans(baseDb);
  return {
    get state() {
      return state;
    },
    query: wrapped.query.bind(wrapped),
    connect: wrapped.connect.bind(wrapped),
    end: wrapped.end.bind(wrapped)
  };
}
