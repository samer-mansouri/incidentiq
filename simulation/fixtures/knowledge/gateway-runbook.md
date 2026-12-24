# sim-gateway Runbook

## Service Role

`sim-gateway` is the reverse proxy for the e-commerce simulator. It forwards incoming HTTP requests, `content-type`, `authorization`, `x-session-token`, and trace propagation headers to downstream services.

## Routing Table

- `GET/POST /auth/*` -> `AUTH_URL` (`sim-auth`)
- `GET /products`, `POST /inventory/*` -> `INVENTORY_URL` (`sim-inventory`)
- `POST /checkout` -> `ORDER_URL/orders/checkout` (`sim-order`)
- `GET/POST /orders/*` -> `ORDER_URL/orders/*` (`sim-order`)
- Any unmatched path returns `404` (`{ "error": "not_found" }`).

## Timeouts and Error Handling

- Upstream requests use an `AbortController` with a 10,000 ms (10 second) timeout.
- Request bodies are capped at 1,048,576 bytes (1 MiB); larger payloads return `413 payload_too_large`.
- If an upstream fetch throws or times out, `sim-gateway` logs `Gateway upstream request failed` and returns `502 bad_gateway` (`Upstream service unavailable`).

## Triage Steps

1. Check `sim-gateway` logs for the failing `path` and `trace_id` to identify which downstream service (`sim-auth`, `sim-inventory`, or `sim-order`) failed or timed out.
2. Verify `/health` and `/ready` on the target downstream service.
3. If `502 bad_gateway` occurs on `/checkout`, inspect `sim-order` and its downstream calls to `sim-inventory` and `sim-payment`.
