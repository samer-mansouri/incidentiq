import type { Queryable } from './db.js';

export interface SeedDemoUser {
  id: string;
  email: string;
  display_name: string;
}

export interface SeedProduct {
  id: string;
  sku: string;
  name: string;
  price_cents: number;
  stock_qty: number;
}

export const DEMO_USERS: readonly SeedDemoUser[] = [
  {
    id: '11111111-1111-4111-8111-111111111101',
    email: 'alex.demo@example.invalid',
    display_name: 'Alex Demo'
  },
  {
    id: '11111111-1111-4111-8111-111111111102',
    email: 'sam.demo@example.invalid',
    display_name: 'Sam Demo'
  },
  {
    id: '11111111-1111-4111-8111-111111111103',
    email: 'jordan.demo@example.invalid',
    display_name: 'Jordan Demo'
  }
] as const;

export const DEMO_PRODUCTS: readonly SeedProduct[] = [
  {
    id: '22222222-2222-4222-8222-222222222201',
    sku: 'SKU-OBS-001',
    name: 'Observability Hoodie',
    price_cents: 4500,
    stock_qty: 50
  },
  {
    id: '22222222-2222-4222-8222-222222222202',
    sku: 'SKU-INC-002',
    name: 'Incident Response Mug',
    price_cents: 1800,
    stock_qty: 100
  },
  {
    id: '22222222-2222-4222-8222-222222222203',
    sku: 'SKU-TRC-003',
    name: 'Distributed Trace Notebook',
    price_cents: 2400,
    stock_qty: 75
  },
  {
    id: '22222222-2222-4222-8222-222222222204',
    sku: 'SKU-STK-004',
    name: 'Telemetry Sticker Pack',
    price_cents: 800,
    stock_qty: 200
  }
] as const;

export async function seedSimulationData(
  db: Queryable
): Promise<{ usersSeeded: number; productsSeeded: number }> {
  let usersSeeded = 0;
  for (const user of DEMO_USERS) {
    const res = await db.query(
      `INSERT INTO simulation.demo_users (id, email, display_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO NOTHING`,
      [user.id, user.email, user.display_name]
    );
    usersSeeded += res.rowCount ?? 0;
  }

  let productsSeeded = 0;
  for (const product of DEMO_PRODUCTS) {
    const res = await db.query(
      `INSERT INTO simulation.products (id, sku, name, price_cents, stock_qty)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (sku) DO NOTHING`,
      [product.id, product.sku, product.name, product.price_cents, product.stock_qty]
    );
    productsSeeded += res.rowCount ?? 0;
  }

  return { usersSeeded, productsSeeded };
}
