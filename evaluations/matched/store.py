"""Platform DB and HTTP helpers for isolated matched-comparison projects."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import urllib.request
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Protocol

from evaluations.matched import SERVICES
from evaluations.matched.hygiene import (
    assert_no_leaks,
    make_incident_fingerprint,
    make_incident_title,
    make_project_identity,
    make_source_name,
)

_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def route_infrastructure(project: "ProjectContext", *, metrics_dir: str = "", source_keys_file: str = "") -> None:
    """Point the metric targets and the container collector at the project of the current case."""
    if source_keys_file:
        _replace_file(Path(source_keys_file), json.dumps({"docker": project.docker_source_key}), 0o600)
    if metrics_dir:
        for path in sorted(Path(metrics_dir).glob("*.json")):
            groups = json.loads(path.read_text(encoding="utf-8"))
            for group in groups:
                group["labels"]["iq_project"] = project.project_id
            _replace_file(path, json.dumps(groups), 0o644)


@contextmanager
def preserved_routing(*, ingestion_key_file: str | None = None, metrics_dir: str = "", source_keys_file: str = "") -> Iterator[None]:
    """Give telemetry back to the project it belonged to, also after a failed run."""
    paths = [Path(p) for p in (ingestion_key_file, source_keys_file) if p]
    paths += sorted(Path(metrics_dir).glob("*.json")) if metrics_dir else []
    saved = {p: (p.read_text(encoding="utf-8"), p.stat().st_mode & 0o777) for p in paths if p.exists()}
    try:
        yield
    finally:
        for path in paths:
            if path in saved:
                _replace_file(path, *saved[path])
            else:
                path.unlink(missing_ok=True)


def _replace_file(path: Path, content: str, mode: int) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(content, encoding="utf-8")
    tmp.chmod(mode)
    os.replace(tmp, path)


@dataclass(frozen=True)
class ProjectContext:
    project_id: str
    workspace_id: str
    project_name: str
    project_slug: str
    ingestion_key: str
    deployment_source_id: str
    deployment_source_key: str
    pinned_revisions: tuple[str, ...]
    docker_source_key: str = ""


class SqlExecutor(Protocol):
    """Parameterised SQL executor bound to the platform role."""

    def query(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]: ...
    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None: ...


class PsycopgSqlExecutor:
    """Executes parameterised SQL via psycopg or psycopg2 when available."""

    def __init__(self, dsn: str) -> None:
        if not dsn:
            raise ValueError("DATABASE_URL_PLATFORM is required")
        self.dsn = dsn
        self._driver: str
        try:
            import psycopg  # type: ignore[import-not-found]

            self._mod = psycopg
            self._driver = "psycopg3"
        except ImportError:
            try:
                import psycopg2  # type: ignore[import-not-found]
                import psycopg2.extras  # type: ignore[import-not-found]

                self._mod = psycopg2
                self._driver = "psycopg2"
            except ImportError as exc:
                raise RuntimeError(
                    "psycopg or psycopg2 is required for live PostgreSQL runs "
                    "(or pass a custom SqlExecutor in tests)."
                ) from exc

    def query(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        if self._driver == "psycopg3":
            with self._mod.connect(self.dsn) as conn:
                with conn.cursor(row_factory=self._mod.rows.dict_row) as cur:
                    cur.execute(sql, params)
                    return [dict(r) for r in cur.fetchall()]
        with self._mod.connect(self.dsn) as conn:
            with conn.cursor(cursor_factory=self._mod.extras.RealDictCursor) as cur:
                cur.execute(sql, params)
                return [dict(r) for r in cur.fetchall()]

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        with self._mod.connect(self.dsn) as conn:
            with conn.cursor() as cur:
                cur.execute(sql, params)
            conn.commit()


def _hash_key(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def write_ingestion_key_file(path: str | Path, key: str) -> None:
    """Atomically write the active project ingestion key to EVAL_INGESTION_KEY_FILE."""
    dest = Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (key.strip() + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    os.replace(tmp, dest)


class VectorCopier:
    """Copies the stored vectors of one knowledge revision to a case project, without new embedding calls."""

    def __init__(self, base_url: str, collection: str, api_key: str = "") -> None:
        self.url = f"{base_url.rstrip('/')}/collections/{collection}/points"
        self.headers = {"Content-Type": "application/json", **({"api-key": api_key} if api_key else {})}

    def _send(self, method: str, suffix: str, body: dict[str, Any]) -> dict[str, Any]:
        req = urllib.request.Request(self.url + suffix, data=json.dumps(body).encode(), headers=self.headers, method=method)
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read())

    def copy(
        self,
        *,
        source_project_id: str,
        source_revision_id: str,
        project_id: str,
        source_id: str,
        revision_id: str,
        chunk_ids: dict[str, str],
    ) -> None:
        points: list[dict[str, Any]] = []
        offset: Any = None
        while True:
            page = self._send("POST", "/scroll", {
                "filter": {"must": [
                    {"key": "project_id", "match": {"value": source_project_id}},
                    {"key": "revision_id", "match": {"value": source_revision_id}},
                ]},
                "limit": 128, "with_payload": True, "with_vector": True, **({"offset": offset} if offset else {}),
            })["result"]
            for point in page["points"]:
                new_id = chunk_ids.get(str(point["id"]))
                if new_id is None:
                    continue
                payload = {**point["payload"], "project_id": project_id, "source_id": source_id, "revision_id": revision_id}
                if "chunk_id" in payload:
                    payload["chunk_id"] = new_id
                points.append({"id": new_id, "vector": point["vector"], "payload": payload})
            offset = page.get("next_page_offset")
            if not offset:
                break
        if len(points) != len(chunk_ids):
            raise RuntimeError(f"The vector store holds {len(points)} of {len(chunk_ids)} chunks of the template project")
        for i in range(0, len(points), 128):
            self._send("PUT", "?wait=true", {"points": points[i : i + 128]})


def create_case_project(
    db: SqlExecutor,
    *,
    run_tag: str,
    case_index: int,
    seed: int,
    source_project_id: str,
    ingestion_key_file: str | Path | None = None,
    forbidden_case_ids: tuple[str, ...] = (),
    vectors: "VectorCopier | None" = None,
) -> ProjectContext:
    """Create a fresh isolated project with services, keys, and cloned active knowledge."""
    if not _UUID_RE.fullmatch(source_project_id):
        raise ValueError("source_project_id must be a valid UUID")

    project_id = str(uuid.uuid4())
    project_name, project_slug = make_project_identity(run_tag, case_index, seed)
    ing_name = make_source_name("ing", seed)
    dep_src_name = make_source_name("dep", seed)
    assert_no_leaks(
        {"project_name": project_name, "project_slug": project_slug, "ing_name": ing_name, "dep_src_name": dep_src_name},
        forbidden_case_ids=forbidden_case_ids,
    )

    ws_rows = db.query(
        "SELECT workspace_id::text AS workspace_id FROM platform.projects WHERE id = %s",
        (source_project_id,),
    )
    if not ws_rows:
        raise RuntimeError(f"Template project {source_project_id} not found")
    workspace_id = str(ws_rows[0]["workspace_id"])

    raw_ing_key = f"iq_ing_{uuid.uuid4().hex}"
    raw_dep_key = f"iqs_{uuid.uuid4().hex}"
    dep_source_id = str(uuid.uuid4())

    db.execute(
        """
        INSERT INTO platform.projects (id, workspace_id, name, slug, environment)
        VALUES (%s, %s, %s, %s, 'simulation')
        """,
        (project_id, workspace_id, project_name, project_slug),
    )

    # Clone services from template project if present, else seed canonical sim-* services.
    src_services = db.query(
        """
        SELECT slug, display_name, environment, repository_mapping, dependencies
        FROM platform.services
        WHERE project_id = %s
        """,
        (source_project_id,),
    )
    if src_services:
        for svc in src_services:
            db.execute(
                """
                INSERT INTO platform.services (id, project_id, slug, display_name, environment, repository_mapping, dependencies)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    str(uuid.uuid4()),
                    project_id,
                    svc["slug"],
                    svc["display_name"],
                    svc["environment"],
                    svc.get("repository_mapping"),
                    list(svc.get("dependencies") or []),
                ),
            )
    else:
        for slug in sorted(SERVICES):
            db.execute(
                """
                INSERT INTO platform.services (id, project_id, slug, display_name, environment)
                VALUES (%s, %s, %s, %s, 'simulation')
                """,
                (str(uuid.uuid4()), project_id, slug, slug),
            )

    db.execute(
        """
        INSERT INTO platform.ingestion_keys (id, project_id, name, key_prefix, key_hash, scopes)
        VALUES (%s, %s, %s, %s, %s, ARRAY['telemetry:write']::text[])
        """,
        (str(uuid.uuid4()), project_id, ing_name, raw_ing_key[:12], _hash_key(raw_ing_key)),
    )

    db.execute(
        """
        INSERT INTO platform.event_sources (
            id, project_id, name, source_type, source_instance, environment, key_prefix, key_hash
        ) VALUES (%s, %s, %s, 'deployment', %s, 'simulation', %s, %s)
        """,
        (dep_source_id, project_id, dep_src_name, dep_src_name, raw_dep_key[:12], _hash_key(raw_dep_key)),
    )

    raw_docker_key = f"iqs_{uuid.uuid4().hex}"
    docker_name = make_source_name("host", seed)
    db.execute(
        """
        INSERT INTO platform.event_sources (
            id, project_id, name, source_type, source_instance, environment, key_prefix, key_hash
        ) VALUES (%s, %s, %s, 'docker', %s, 'simulation', %s, %s)
        """,
        (str(uuid.uuid4()), project_id, docker_name, docker_name, raw_docker_key[:12], _hash_key(raw_docker_key)),
    )

    # Clone active knowledge sources, active revisions, and chunks into the fresh project.
    ks_rows = db.query(
        """
        SELECT id::text AS id, type, uri, display_name, active_revision_id::text AS active_revision_id
        FROM platform.knowledge_sources
        WHERE project_id = %s AND status = 'active' AND active_revision_id IS NOT NULL
        ORDER BY created_at ASC
        """,
        (source_project_id,),
    )
    pinned: list[str] = []
    for ks in ks_rows:
        new_ks_id = str(uuid.uuid4())
        new_rev_id = str(uuid.uuid4())
        db.execute(
            """
            INSERT INTO platform.knowledge_sources (id, project_id, type, uri, display_name, status)
            VALUES (%s, %s, %s, %s, %s, 'active')
            """,
            (new_ks_id, project_id, ks["type"], ks["uri"], ks["display_name"]),
        )
        db.execute(
            """
            INSERT INTO platform.source_revisions (
                id, project_id, source_id, revision, content_hash, embedding_model,
                embedding_dim, chunk_count, status, indexed_at
            )
            SELECT %s, %s, %s, revision, content_hash, embedding_model,
                   embedding_dim, chunk_count, 'active', indexed_at
            FROM platform.source_revisions
            WHERE project_id = %s AND id = %s
            """,
            (new_rev_id, project_id, new_ks_id, source_project_id, ks["active_revision_id"]),
        )
        db.execute(
            """
            UPDATE platform.knowledge_sources
            SET active_revision_id = %s
            WHERE project_id = %s AND id = %s
            """,
            (new_rev_id, project_id, new_ks_id),
        )
        # The new chunk id is derived from the old one, so the copied vector can carry the same id.
        chunk_ids = {
            str(r["id"]): str(uuid.uuid5(uuid.UUID(new_rev_id), str(r["id"])))
            for r in db.query(
                "SELECT id::text AS id FROM platform.chunks WHERE project_id = %s AND revision_id = %s",
                (source_project_id, ks["active_revision_id"]),
            )
        }
        for old_id, new_id in chunk_ids.items():
            db.execute(
                """
                INSERT INTO platform.chunks (
                    id, project_id, source_id, revision_id, service_slug, source_type,
                    path, line_start, line_end, symbol, heading, text_hash, text
                )
                SELECT %s, %s, %s, %s, service_slug, source_type,
                       path, line_start, line_end, symbol, heading, text_hash, text
                FROM platform.chunks
                WHERE project_id = %s AND id = %s
                """,
                (new_id, project_id, new_ks_id, new_rev_id, source_project_id, old_id),
            )
        if vectors is not None and chunk_ids:
            vectors.copy(
                source_project_id=source_project_id,
                source_revision_id=ks["active_revision_id"],
                project_id=project_id,
                source_id=new_ks_id,
                revision_id=new_rev_id,
                chunk_ids=chunk_ids,
            )
        pinned.append(new_rev_id)

    if ingestion_key_file:
        write_ingestion_key_file(ingestion_key_file, raw_ing_key)

    return ProjectContext(
        project_id=project_id,
        workspace_id=workspace_id,
        project_name=project_name,
        project_slug=project_slug,
        ingestion_key=raw_ing_key,
        deployment_source_id=dep_source_id,
        deployment_source_key=raw_dep_key,
        pinned_revisions=tuple(pinned),
        docker_source_key=raw_docker_key,
    )


def wait_for_active_revisions(
    db: SqlExecutor,
    project_id: str,
    expected_count: int,
    *,
    timeout_seconds: float = 30.0,
    sleep_fn: Callable[[float], None] | None = None,
) -> tuple[str, ...]:
    """Wait until the project's knowledge revisions are active."""
    import time

    sleeper = sleep_fn or time.sleep
    deadline = time.monotonic() + timeout_seconds
    while True:
        rows = db.query(
            """
            SELECT active_revision_id::text AS rev_id
            FROM platform.knowledge_sources
            WHERE project_id = %s AND status = 'active' AND active_revision_id IS NOT NULL
            ORDER BY created_at ASC
            """,
            (project_id,),
        )
        revs = tuple(str(r["rev_id"]) for r in rows)
        if len(revs) >= expected_count:
            return revs
        if time.monotonic() >= deadline:
            return revs
        sleeper(1.0)


def ensure_manual_incident(
    db: SqlExecutor,
    *,
    project_id: str,
    seed: int,
    affected_services: list[str],
    opened_at_iso: str,
    last_seen_at_iso: str,
    forbidden_case_ids: tuple[str, ...] = (),
) -> str:
    """Insert a manual incident (opaque title) when the detector opened none."""
    incident_id = str(uuid.uuid4())
    title = make_incident_title(seed)
    fingerprint = make_incident_fingerprint(project_id, seed)
    assert_no_leaks({"title": title, "fingerprint": fingerprint}, forbidden_case_ids=forbidden_case_ids)
    db.execute(
        """
        INSERT INTO platform.incidents (
            id, project_id, fingerprint, title, state, severity, origin,
            affected_services, occurrence_count, version, opened_at, last_seen_at
        ) VALUES (%s, %s, %s, %s, 'INVESTIGATING', 'medium', 'manual', %s, 1, 1, %s, %s)
        """,
        (incident_id, project_id, fingerprint, title, affected_services, opened_at_iso, last_seen_at_iso),
    )
    return incident_id


def insert_running_investigation(
    db: SqlExecutor,
    *,
    project_id: str,
    incident_id: str,
    strategy: str,
    provider_mode: str,
    input_window: dict[str, str],
    pinned_revisions: tuple[str, ...],
    model_id: str | None = None,
) -> tuple[str, int]:
    """Insert an investigation row with the next attempt number and state RUNNING."""
    rows = db.query(
        """
        SELECT COALESCE(MAX(attempt), 0) + 1 AS next_attempt
        FROM platform.investigations
        WHERE project_id = %s AND incident_id = %s
        """,
        (project_id, incident_id),
    )
    attempt = int(rows[0]["next_attempt"]) if rows else 1
    inv_id = str(uuid.uuid4())
    config_hash = hashlib.sha256(
        json.dumps(
            {
                "strategy": strategy,
                "provider_mode": provider_mode,
                "model_id": model_id,
                "input_window": input_window,
            },
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    db.execute(
        """
        INSERT INTO platform.investigations (
            id, project_id, incident_id, attempt, state, config_hash,
            input_window, pinned_revisions, model_id, provider_mode, strategy, started_at
        ) VALUES (%s, %s, %s, %s, 'RUNNING', %s, %s::jsonb, %s::jsonb, %s, %s, %s, now())
        """,
        (
            inv_id,
            project_id,
            incident_id,
            attempt,
            config_hash,
            json.dumps(input_window),
            json.dumps(list(pinned_revisions)),
            model_id,
            provider_mode,
            strategy,
        ),
    )
    return inv_id, attempt


def finish_investigation(
    db: SqlExecutor,
    *,
    project_id: str,
    investigation_id: str,
    state: str,
    latency_ms: int,
    token_usage: dict[str, Any] | None = None,
    model_id: str | None = None,
    prompt_version: str | None = None,
    error_message: str | None = None,
) -> None:
    db.execute(
        """
        UPDATE platform.investigations
        SET state = %s,
            latency_ms = %s,
            token_usage = %s::jsonb,
            model_id = COALESCE(%s, model_id),
            prompt_version = COALESCE(%s, prompt_version),
            error_message = %s,
            finished_at = now()
        WHERE project_id = %s AND id = %s
        """,
        (
            state,
            latency_ms,
            json.dumps(token_usage) if token_usage is not None else None,
            model_id,
            prompt_version,
            error_message[:1000] if error_message else None,
            project_id,
            investigation_id,
        ),
    )


def list_validated_memories(db: SqlExecutor, project_id: str) -> list[str]:
    rows = db.query(
        """
        SELECT id::text AS id
        FROM platform.incident_memory
        WHERE project_id = %s AND trust = 'validated'
        ORDER BY occurred_at DESC
        """,
        (project_id,),
    )
    return [str(r["id"]) for r in rows]


def load_history(path: str | Path) -> list[dict[str, Any]]:
    """Reviewed past incidents. They come from the dev split only and are written before any run."""
    entries = json.loads(Path(path).read_text(encoding="utf-8"))["incidents"]
    for entry in entries:
        if not str(entry["from_case"]).startswith("mc-d"):
            raise PermissionError(f"History entry {entry['from_case']!r} is not from the dev split")
        assert_no_leaks({"summary": entry["summary"], "signals": entry["signals"], "resolution": entry["resolution"]})
    return entries


def seed_history(
    db: SqlExecutor,
    *,
    project_id: str,
    entries: list[dict[str, Any]],
    current_case_id: str,
    now: datetime | None = None,
) -> int:
    """Give a case project its reviewed past incidents, leaving out the case that is being evaluated."""
    base = now or datetime.now(timezone.utc)
    kept = [e for e in entries if e["from_case"] != current_case_id]
    for idx, entry in enumerate(kept):
        occurred = (base - timedelta(days=7 + idx)).isoformat()
        incident_id = str(uuid.uuid4())
        db.execute(
            """
            INSERT INTO platform.incidents (
                id, project_id, fingerprint, title, state, severity, origin,
                affected_services, occurrence_count, version, opened_at, last_seen_at
            ) VALUES (%s, %s, %s, %s, 'RESOLVED', 'medium', 'manual', %s, 1, 1, %s, %s)
            """,
            (
                incident_id, project_id, make_incident_fingerprint(project_id, -1 - idx), make_incident_title(-1 - idx),
                entry["affected_services"], occurred, occurred,
            ),
        )
        db.execute(
            """
            INSERT INTO platform.incident_memory (
                id, project_id, incident_id, revision, trust, cause_category, origin_service,
                affected_services, signals, summary, resolution, reviewed_at, occurred_at
            ) VALUES (%s, %s, %s, 1, 'validated', %s, %s, %s, %s, %s, %s, now(), %s)
            """,
            (
                str(uuid.uuid4()), project_id, incident_id, entry["cause_category"], entry["origin_service"],
                entry["affected_services"], entry["signals"], entry["summary"], entry["resolution"], occurred,
            ),
        )
    return len(kept)
