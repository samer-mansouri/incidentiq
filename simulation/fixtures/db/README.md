# Simulation DB Fixtures

Deterministic synthetic seed fixtures for `simulation.demo_users` and `simulation.products`.
No real customer, credential, or payment card data is included.

- `seed.sql`: Idempotent SQL seed script for `DATABASE_URL_SIMULATION`.
- `fixtures.json`: Canonical JSON fixture manifest consumed by traffic and test scripts.

Apply manually with:
```bash
psql "$DATABASE_URL_SIMULATION" -f simulation/fixtures/db/seed.sql
```
