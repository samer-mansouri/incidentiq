#!/usr/bin/env python3
"""Idempotent seed script for IncidentIQ simulation and platform schemas."""

from __future__ import annotations

import hashlib
import os
import secrets
import subprocess
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[2]
SIM_SEED_SQL = ROOT_DIR / "simulation" / "fixtures" / "db" / "seed.sql"


def hash_scrypt(password: str) -> str:
    """Hash a password using Node-compatible scrypt format."""
    salt = secrets.token_hex(16)
    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt.encode("utf-8"),
        n=16384,
        r=8,
        p=1,
        dklen=64,
    )
    return f"scrypt:{salt}:{derived.hex()}"


def sql_escape(value: str) -> str:
    return value.replace("'", "''")


def run_psql(sql: str, db_user: str = "postgres", db_name: str = "incidentiq") -> None:
    container = os.environ.get("POSTGRES_CONTAINER", "incidentiq-postgres")
    cmd = ["docker", "exec", "-i", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", db_user, "-d", db_name]
    proc = subprocess.run(cmd, input=sql, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"psql failed ({proc.returncode}): {proc.stderr.strip()}")


def main() -> int:
    if not SIM_SEED_SQL.is_file():
        print(f"ERROR: Missing simulation seed file: {SIM_SEED_SQL}", file=sys.stderr)
        return 1

    sim_sql = SIM_SEED_SQL.read_text(encoding="utf-8")
    run_psql(sim_sql)
    run_psql("UPDATE simulation.products SET stock_qty = GREATEST(stock_qty, 10000);")

    default_pw = os.environ.get("INCIDENTIQ_DEMO_PASSWORD", "IncidentIQ-Local-Dev-123!")
    e2e_pw = os.environ.get("E2E_PASSWORD", "IncidentIQ-E2E-Local-Only-123!")

    admin_hash = sql_escape(hash_scrypt(default_pw))
    lead_hash = sql_escape(hash_scrypt(default_pw))
    eng_hash = sql_escape(hash_scrypt(default_pw))
    tenantb_hash = sql_escape(hash_scrypt(default_pw))
    op_hash = sql_escape(hash_scrypt(default_pw))
    e2e_hash = sql_escape(hash_scrypt(e2e_pw))

    platform_sql = f"""
INSERT INTO platform.workspaces (id, name)
VALUES
  ('11111111-1111-4111-8111-111111111111', 'IncidentIQ Demo'),
  ('22222222-2222-4222-8222-222222222222', 'Other Tenant')
ON CONFLICT DO NOTHING;

INSERT INTO platform.users (id, email, password_hash)
VALUES
  ('10000000-0000-4000-8000-000000000001', 'admin@incidentiq.local', '{admin_hash}'),
  ('10000000-0000-4000-8000-000000000002', 'lead@incidentiq.local', '{lead_hash}'),
  ('10000000-0000-4000-8000-000000000003', 'engineer@incidentiq.local', '{eng_hash}'),
  ('20000000-0000-4000-8000-000000000001', 'tenantb@incidentiq.local', '{tenantb_hash}'),
  ('33333333-3333-4333-8333-333333333333', 'operator@incidentiq.local', '{op_hash}')
ON CONFLICT DO NOTHING;

INSERT INTO platform.users (id, email, password_hash)
VALUES
  ('10000000-0000-4000-8000-000000000099', 'e2e-lead@incidentiq.local', '{e2e_hash}')
ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash;

INSERT INTO platform.memberships (id, user_id, workspace_id, role, capabilities)
VALUES
  ('11111111-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'admin', '{{}}'),
  ('11111111-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'incident_lead', '{{}}'),
  ('11111111-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'engineer', '{{}}'),
  ('21111111-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222', 'incident_lead', '{{}}'),
  ('11111111-0000-4000-8000-000000000099', '10000000-0000-4000-8000-000000000099', '11111111-1111-4111-8111-111111111111', 'admin', '{{}}')
ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role;

INSERT INTO platform.projects (id, workspace_id, name, slug, environment)
VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'Demo E-Commerce', 'demo-ecommerce', 'simulation'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '22222222-2222-4222-8222-222222222222', 'Other Tenant App', 'other-tenant', 'simulation')
ON CONFLICT DO NOTHING;

-- A slug has to match the service name in telemetry. Earlier seeds left out the prefix.
UPDATE platform.services s SET slug = 'sim-' || s.slug
WHERE s.project_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  AND s.slug IN ('gateway', 'auth', 'inventory', 'payment', 'order')
  AND NOT EXISTS (SELECT 1 FROM platform.services o WHERE o.project_id = s.project_id AND o.slug = 'sim-' || s.slug);

INSERT INTO platform.services (project_id, slug, display_name, environment, dependencies)
VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sim-gateway', 'Gateway', 'simulation', '{{sim-auth,sim-inventory,sim-order}}'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sim-auth', 'Auth', 'simulation', '{{}}'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sim-inventory', 'Inventory', 'simulation', '{{}}'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sim-payment', 'Payment', 'simulation', '{{}}'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sim-order', 'Order', 'simulation', '{{sim-inventory,sim-payment}}')
ON CONFLICT DO NOTHING;

UPDATE platform.services s SET dependencies = d.deps
FROM (VALUES ('sim-gateway', ARRAY['sim-auth','sim-inventory','sim-order']), ('sim-order', ARRAY['sim-inventory','sim-payment'])) AS d(slug, deps)
WHERE s.project_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND s.slug = d.slug AND s.dependencies = '{{}}';

INSERT INTO platform.knowledge_sources (id, project_id, type, uri, display_name, status)
VALUES
  ('7a2b5475-9dab-4ee5-b0fc-9a8d27b0a94d', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'code', 'simulation/payment', 'Payment Service Source', 'active'),
  ('7a2b5475-9dab-4ee5-b0fc-9a8d27b0a94e', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'runbook', 'simulation/fixtures/knowledge', 'Service Runbooks', 'active')
ON CONFLICT DO NOTHING;
"""
    run_psql(platform_sql)
    print("OK: Idempotent simulation + platform seed completed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
