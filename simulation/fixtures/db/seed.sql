-- Deterministic synthetic seed fixtures for the IncidentIQ e-commerce simulator.
-- Idempotent: safe to re-run against DATABASE_URL_SIMULATION (simulation schema).

INSERT INTO simulation.demo_users (id, email, display_name)
VALUES
  ('11111111-1111-4111-8111-111111111101', 'alex.demo@example.invalid', 'Alex Demo'),
  ('11111111-1111-4111-8111-111111111102', 'sam.demo@example.invalid', 'Sam Demo'),
  ('11111111-1111-4111-8111-111111111103', 'jordan.demo@example.invalid', 'Jordan Demo')
ON CONFLICT (email) DO NOTHING;

INSERT INTO simulation.products (id, sku, name, price_cents, stock_qty)
VALUES
  ('22222222-2222-4222-8222-222222222201', 'SKU-OBS-001', 'Observability Hoodie', 4500, 50),
  ('22222222-2222-4222-8222-222222222202', 'SKU-INC-002', 'Incident Response Mug', 1800, 100),
  ('22222222-2222-4222-8222-222222222203', 'SKU-TRC-003', 'Distributed Trace Notebook', 2400, 75),
  ('22222222-2222-4222-8222-222222222204', 'SKU-STK-004', 'Telemetry Sticker Pack', 800, 200)
ON CONFLICT (sku) DO NOTHING;
