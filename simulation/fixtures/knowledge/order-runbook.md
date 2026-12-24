# sim-order Runbook

## Service Role

`sim-order` coordinates the checkout saga across `sim-inventory`, `sim-payment`, and PostgreSQL (`simulation.orders`, `simulation.order_items`).

## Checkout Saga (`POST /orders/checkout`)

1. Validate `items` (non-empty array of `{ product_id, quantity }`) and resolve `demo_user_id` or `user_email` from `simulation.demo_users`.
2. Price each item from `simulation.products` and insert a `pending` order and its `order_items`.
3. Call `sim-inventory` `POST /inventory/reserve` with `order_ref` and `items`.
4. Call `sim-payment` `POST /payments/authorize` with `order_ref`, `amount_cents`, and `payment_method_token`.
5. On payment success, mark the order `confirmed` with `payment_ref`.
6. On payment failure or timeout, mark the order `compensated` (or `failed`) and call `sim-inventory` `POST /inventory/release` to release reserved stock.

## Triage Steps

1. Check `sim-order` logs by `trace_id` or `order_ref` to see whether checkout failed during inventory reservation or payment authorization.
2. Elevated `compensated` or `failed` orders with `5xx` responses from `PAYMENT_URL` indicate downstream payment authorization issues.
3. Check `GET /ready` on `sim-order` to verify PostgreSQL readiness.
