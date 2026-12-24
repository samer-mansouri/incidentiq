# sim-payment Runbook

## Service Role

`sim-payment` is a stateless mock payment authorization service called by `sim-order` during checkout.

## Endpoints

- `POST /payments/authorize`: Validates `order_ref` and `amount_cents` (> 0) and returns a `200` authorization response with a generated `payment_ref` (`pay_<hex>`).
- `GET /health` and `GET /ready`: Liveness and readiness probes.

## Common Failure Modes

- Upstream `503` / `5xx` errors on `POST /payments/authorize` cause `sim-order` to abort checkout and release reserved inventory.
- High response latency on `POST /payments/authorize` can trigger upstream request timeouts in `sim-order` and `sim-gateway` (10s gateway timeout).

## Triage Steps

1. Inspect `sim-payment` structured logs for elevated `status_code >= 500` or increased request duration on `/payments/authorize`.
2. Correlate `trace_id` between `sim-order` and `sim-payment` to confirm whether checkout failures originate in payment authorization.
3. Check `GET /health` and `GET /ready` to verify the service process is responsive.
