# sim-auth Runbook

## Service Role

`sim-auth` issues and verifies bearer session tokens for demo users in the simulator.

## Endpoints

- `POST /auth/login`: Accepts `{ "email": "..." }`, looks up `simulation.demo_users`, generates a 32-byte random hex token, stores its SHA-256 `token_hash` in `simulation.demo_sessions` with a 24-hour TTL, and returns `{ token, user, expires_at }`.
- `GET /auth/verify`: Extracts the token from `Authorization: Bearer <token>` or `x-session-token`, hashes it with SHA-256, and queries `simulation.demo_sessions` joined with `simulation.demo_users` where `expires_at > now()`.

## Common Errors

- `400 invalid_request`: Missing or malformed `email` on `/auth/login`.
- `401 invalid_credentials`: Email does not exist in `simulation.demo_users`.
- `401 unauthorized`: Missing token, unknown token hash, or expired session (`expires_at <= now()`).

## Triage Steps

1. Check `GET /ready` on `sim-auth` to confirm PostgreSQL connectivity (`checkDbReady`).
2. For unexpected `401` responses on `/auth/verify`, verify that callers send either `Authorization: Bearer <token>` or `x-session-token` and that the session has not expired.
3. Confirm `simulation.demo_users` is seeded if all login attempts fail with `401 invalid_credentials`.
