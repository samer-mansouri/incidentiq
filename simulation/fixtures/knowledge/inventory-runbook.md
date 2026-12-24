# sim-inventory Runbook

## Service Role

`sim-inventory` serves the product catalog and manages atomic stock reservations in PostgreSQL.

## Endpoints

- `GET /products`: Lists all products ordered by `sku` from `simulation.products`.
- `POST /inventory/reserve`: Runs a database transaction (`withTransaction`), locks each product row with `SELECT ... FOR UPDATE`, verifies `stock_qty >= quantity`, decrements `stock_qty`, and inserts `reserved` rows in `simulation.inventory_reservations`.
- `POST /inventory/release`: Releases `reserved` rows for a given `order_ref` and restores `stock_qty` on `simulation.products`.

## Common Errors

- `404 product_not_found`: Requested `product_id` does not exist in `simulation.products`.
- `409 insufficient_stock`: `stock_qty` is less than requested `quantity`.

## Triage Steps

1. Verify `GET /ready` to confirm database connectivity.
2. If `409 insufficient_stock` spikes unexpectedly, inspect `simulation.inventory_reservations` for stuck `reserved` rows whose orders were never released.
3. Monitor lock wait times if concurrent checkouts target the same high-demand SKU (`FOR UPDATE` row lock).
