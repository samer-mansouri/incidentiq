# E-Commerce Simulator Architecture Overview

## Service Topology

The e-commerce simulator consists of five HTTP services backed by a shared PostgreSQL `simulation` schema:

- **sim-gateway**: Public entry point that routes external requests to downstream services.
  - `/auth/*` -> `sim-auth`
  - `/products` and `/inventory/*` -> `sim-inventory`
  - `/checkout` -> `sim-order` (`/orders/checkout`)
  - `/orders/*` -> `sim-order`
- **sim-auth**: Handles demo user login (`/auth/login`) and session verification (`/auth/verify`) against `simulation.demo_users` and `simulation.demo_sessions`.
- **sim-inventory**: Manages product catalog (`/products`) and stock reservations (`/inventory/reserve`, `/inventory/release`) against `simulation.products` and `simulation.inventory_reservations`.
- **sim-order**: Orchestrates checkout (`/orders/checkout`) and order queries (`/orders/:id`) using `simulation.orders` and `simulation.order_items`. Calls `sim-inventory` and `sim-payment`.
- **sim-payment**: Authorizes mock card/token payments (`/payments/authorize`) and exposes `/health` and `/ready`.

## Request Flow and Trace Propagation

Every service uses `@incidentiq/sim-shared` (`createServiceServer` and `buildPropagationHeaders`) to propagate `traceparent` / correlation headers across HTTP hops and emit structured JSON logs with `service`, `trace_id`, `span_id`, and `status_code`.

## Data Ownership

- `simulation.demo_users`, `simulation.demo_sessions`: owned by `sim-auth`.
- `simulation.products`, `simulation.inventory_reservations`: owned by `sim-inventory`.
- `simulation.orders`, `simulation.order_items`: owned by `sim-order`.
- `sim-gateway` and `sim-payment` are stateless HTTP services.
