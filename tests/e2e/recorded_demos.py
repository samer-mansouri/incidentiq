#!/usr/bin/env python3
"""Keeps the results of real demonstrations, so that they can be inspected without the lab that produced them.

  load     put the recording into its own read-only project (safe to repeat)
  verify   compare the loaded project with the recording, row by row
  export   write a new recording from incidents of a running stack

Rows are copied as they were stored, including wrong diagnoses. Only identifiers, the people behind reviews and the
source keys are replaced. Traces and logs are limited to those that an investigation cited.
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

BUNDLE = Path(__file__).parent / "recordings" / "demonstrations.json.gz"
SPACE = uuid.UUID("6f0c1d6e-7f0e-4c55-9a55-3f1b0f3a4c11")
WORKSPACE, PROJECT, REVIEWER = (str(uuid.uuid5(SPACE, name)) for name in ("workspace", "project", "reviewer"))
DEMO_WORKSPACE = "11111111-1111-4111-8111-111111111111"
SLUG = "recorded-demonstrations"
UUID_RE = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
# Parents first, so that foreign keys hold while loading.
TABLES = [
    "services", "event_sources", "infra_events", "deployments", "detector_windows", "alerts", "incidents", "incident_alerts",
    "investigations", "investigation_steps", "findings", "evidence", "reviews", "incident_memory", "postmortems",
    "audit_events", "trace_spans", "telemetry_events",
]
FORBIDDEN = re.compile(r"/home/|/Users/|sk-[A-Za-z0-9_-]{16,}|iq[ks]_[0-9a-f]{16,}|BEGIN [A-Z ]*PRIVATE KEY|[\w.+-]+@(?!incidentiq\.local)[\w-]+\.[a-z]{2,}", re.I)


def psql(sql: str) -> str:
    container = os.environ.get("POSTGRES_CONTAINER", "incidentiq-postgres")
    cmd = ["docker", "exec", "-i", container, "sh", "-c", 'psql -q -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-incidentiq}" -tA']
    proc = subprocess.run(cmd, input=f"SET client_min_messages=warning; SET timezone='UTC';\n{sql}", text=True, capture_output=True)
    if proc.returncode != 0:
        raise SystemExit(f"psql failed: {proc.stderr.strip()[:800]}")
    return proc.stdout.strip()


def rows(table: str, where: str) -> list[dict[str, Any]]:
    out = psql(f"SELECT COALESCE(json_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]') FROM platform.{table} t WHERE {where};")
    return json.loads(out)


def quoted(ids: list[str]) -> str:
    return "(" + ",".join(f"'{uuid.UUID(i)}'" for i in ids) + ")"


def export(incidents: list[str], captured: str) -> None:
    ids = quoted(incidents)
    projects = quoted([r["project_id"] for r in rows("incidents", f"id IN {ids}")])
    investigations = f"investigation_id IN (SELECT id FROM platform.investigations WHERE incident_id IN {ids})"
    alerts = f"id IN (SELECT alert_id FROM platform.incident_alerts WHERE incident_id IN {ids})"
    data = {
        "incidents": rows("incidents", f"id IN {ids}"),
        "incident_alerts": rows("incident_alerts", f"incident_id IN {ids}"),
        "alerts": rows("alerts", alerts),
        "investigations": rows("investigations", f"incident_id IN {ids}"),
        **{t: rows(t, investigations) for t in ("investigation_steps", "findings", "evidence")},
        **{t: rows(t, f"incident_id IN {ids}") for t in ("reviews", "incident_memory", "postmortems")},
        **{t: rows(t, f"project_id IN {projects}") for t in ("infra_events", "deployments")},
        "audit_events": rows("audit_events", f"project_id IN {projects} AND (resource_id IN {ids} OR resource_id IN (SELECT id::text FROM platform.investigations WHERE incident_id IN {ids}))"),
    }
    cited = " ".join(f"{e['source_ref']} {e['excerpt']}" for e in data["evidence"])
    traces = sorted(set(re.findall(r"\b[0-9a-f]{32}\b", cited)))
    logs = sorted({e["source_ref"] for e in data["evidence"] if e["kind"] == "log_event"})
    literal = lambda values: "(" + ",".join("'" + v.replace("'", "''") + "'" for v in values or ["-"]) + ")"  # noqa: E731
    data["trace_spans"] = rows("trace_spans", f"project_id IN {projects} AND trace_id IN {literal(traces)}")
    data["telemetry_events"] = rows("telemetry_events", f"project_id IN {projects} AND (event_id IN {literal(logs)} OR trace_id IN {literal(traces)})")
    windows = {a["detector_window_id"] for a in data["alerts"] if a["detector_window_id"]} | {u for u in UUID_RE.findall(cited)}
    data["detector_windows"] = rows("detector_windows", f"project_id IN {projects} AND id IN {quoted(sorted(windows))}")
    data["event_sources"] = rows("event_sources", f"id IN {quoted(sorted({e['source_id'] for e in data['infra_events']}))}")
    used = {s for i in data["incidents"] for s in i["affected_services"]} | {s["service_slug"] for s in data["trace_spans"]}
    services = {s["slug"]: s for s in rows("services", f"project_id IN {projects} AND slug IN {literal(sorted(used))}")}
    data["services"] = list(services.values())

    own = {r["id"] for table in data.values() for r in table if "id" in r}
    renamed = {i: str(uuid.uuid5(SPACE, i)) for i in own}
    for source in data["event_sources"]:
        source.update(name=f"{source['name']} (recorded)"[:120], key_prefix="recorded", key_hash=f"recorded:{renamed[source['id']]}", previous_key_hash=None,
                      previous_key_expires_at=None, revoked_at=captured)
    for table, records in data.items():
        for r in records:
            r.pop("tsv", None)
            for key in ("created_by", "actor_id", "reviewed_by"):
                if r.get(key):
                    r[key] = REVIEWER
            for key in ("batch_id", "service_id"):
                if key in r:
                    r[key] = None
            if "project_id" in r:
                r["project_id"] = PROJECT
            if "workspace_id" in r:
                r["workspace_id"] = WORKSPACE
    names = [s["name"] for s in data["event_sources"]]
    for n, source in enumerate(data["event_sources"]):
        if names.count(source["name"]) > 1:
            source["name"] = f"{source['name']} {n + 1}"
    text = UUID_RE.sub(lambda m: renamed.get(m.group(0), m.group(0)), json.dumps({"captured_at": captured, "tables": {t: data[t] for t in TABLES}}, sort_keys=True))
    leak = FORBIDDEN.search(text)
    if leak:
        raise SystemExit(f"Refusing to write the recording: private text near ...{text[max(0, leak.start() - 80):leak.end()]}")
    BUNDLE.parent.mkdir(exist_ok=True)
    with gzip.GzipFile(BUNDLE, "wb", mtime=0) as f:
        f.write(text.encode())
    print(f"Wrote {BUNDLE.name}: {BUNDLE.stat().st_size // 1024} KB, " + ", ".join(f"{len(data[t])} {t}" for t in TABLES if data[t]))


def bundle() -> dict[str, Any]:
    return json.loads(gzip.decompress(BUNDLE.read_bytes()))


def load() -> None:
    content = bundle()
    day = content["captured_at"][:10]
    sql = [
        "BEGIN;",
        f"INSERT INTO platform.workspaces (id, name) VALUES ('{WORKSPACE}', 'Recorded demonstrations') ON CONFLICT DO NOTHING;",
        # No password can produce this hash, so nobody can sign in as the recorded reviewer.
        f"INSERT INTO platform.users (id, email, password_hash) VALUES ('{REVIEWER}', 'recorded-reviewer@incidentiq.local', 'disabled') ON CONFLICT DO NOTHING;",
        f"INSERT INTO platform.projects (id, workspace_id, name, slug, environment, settings) VALUES ('{PROJECT}', '{WORKSPACE}', 'Recorded demonstrations ({day})', '{SLUG}', 'simulation', '{{\"read_only\": true}}') ON CONFLICT DO NOTHING;",
        # Everyone in the demo workspace may read the recording. The API refuses every change to a read-only project.
        f"INSERT INTO platform.memberships (user_id, workspace_id, role) SELECT user_id, '{WORKSPACE}', 'engineer' FROM platform.memberships m WHERE workspace_id = '{DEMO_WORKSPACE}' "
        f"AND NOT EXISTS (SELECT 1 FROM platform.memberships x WHERE x.user_id = m.user_id AND x.workspace_id = '{WORKSPACE}');",
    ]
    for table in TABLES:
        records = content["tables"][table]
        if not records:
            continue
        columns = ", ".join(f'"{c}"' for c in records[0])
        payload = json.dumps(records)
        if "$rec$" in payload:
            raise SystemExit(f"Unexpected text in {table}")
        sql.append(f"INSERT INTO platform.{table} ({columns}) SELECT {columns} FROM jsonb_populate_recordset(NULL::platform.{table}, $rec${payload}$rec$::jsonb) ON CONFLICT DO NOTHING;")
    psql("\n".join([*sql, "COMMIT;"]))
    verify()


def verify() -> None:
    content = bundle()
    wrong = []
    for table in TABLES:
        expected = content["tables"][table]
        payload = json.dumps(expected)
        columns = ", ".join(f'"{c}"' for c in expected[0]) if expected else "project_id"
        # Both sides pass through the column types, so that only real differences remain.
        missing = psql(
            f"SELECT count(*) FROM (SELECT to_jsonb(e) FROM (SELECT {columns} FROM jsonb_populate_recordset(NULL::platform.{table}, $rec${payload}$rec$::jsonb)) e "
            f"EXCEPT SELECT to_jsonb(s) FROM (SELECT {columns} FROM platform.{table} WHERE project_id = '{PROJECT}') s) d;"
        )
        stored = psql(f"SELECT count(*) FROM platform.{table} WHERE project_id = '{PROJECT}';")
        if missing != "0" or int(stored) != len(expected):
            wrong.append(f"{table}: {len(expected)} recorded, {stored} stored, {missing} missing or changed")
    if wrong:
        raise SystemExit("The loaded project differs from the recording:\n  " + "\n  ".join(wrong))
    total = sum(len(r) for r in content["tables"].values())
    print(f"OK: all {total} recorded rows are present and unchanged. Open the project 'Recorded demonstrations ({content['captured_at'][:10]})'.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("action", choices=["load", "verify", "export"])
    parser.add_argument("--incident", action="append", default=[], help="incident to export, repeatable")
    parser.add_argument("--captured-at", help="time of the recording, ISO 8601, for export")
    args = parser.parse_args()
    if args.action == "export":
        if not args.incident or not args.captured_at:
            parser.error("export needs --incident and --captured-at")
        export(args.incident, args.captured_at)
    elif args.action == "load":
        load()
    else:
        verify()
    return 0


if __name__ == "__main__":
    sys.exit(main())
