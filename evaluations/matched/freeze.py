"""SHA-256 freeze manifest and paid-run guard for the independent evaluation split."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
DEFAULT_INDEPENDENT_DATASET = REPO_ROOT / "evaluations" / "datasets" / "matched" / "independent.json"
DEFAULT_MANIFEST_PATH = (
    REPO_ROOT / "evaluations" / "datasets" / "matched" / "independent.manifest.json"
)
DEFAULT_ENGINE_DIR = REPO_ROOT / "services" / "ai-engine" / "app"
DEFAULT_PROMPTS_DIR = REPO_ROOT / "simulation" / "fixtures" / "knowledge"
# Detection, evidence queries and the simulator shape the result as much as the engine does. The runner is included too,
# because it decides which traffic and telemetry a case sees.
SYSTEM_SOURCES = (
    "apps/api/src/investigation-tools/**/*.ts",
    "apps/api/src/topology/**/*.ts",
    "apps/worker/src/detection/**/*.ts",
    "simulation/*/src/*.ts",
    "evaluations/matched/*.py",
)
DEFAULT_PAID_LOCK_PATH = (
    REPO_ROOT / "evaluations" / "results" / "matched" / ".independent_paid_runs.json"
)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def collect_manifest_files(
    *,
    dataset_path: Path = DEFAULT_INDEPENDENT_DATASET,
    engine_dir: Path = DEFAULT_ENGINE_DIR,
    prompts_dir: Path | None = DEFAULT_PROMPTS_DIR,
    extra_files: list[Path] | None = None,
    root: Path = REPO_ROOT,
) -> list[Path]:
    files: list[Path] = []
    if dataset_path.is_file():
        files.append(dataset_path.resolve())
        history = dataset_path.parent / "history.json"
        if history.is_file():
            files.append(history.resolve())
    if engine_dir.is_dir():
        files.extend(sorted(p.resolve() for p in engine_dir.rglob("*.py") if p.is_file()))
    if prompts_dir is not None and prompts_dir.is_dir():
        files.extend(sorted(p.resolve() for p in prompts_dir.rglob("*.md") if p.is_file()))
    for pattern in SYSTEM_SOURCES:
        files.extend(sorted(p.resolve() for p in root.glob(pattern) if p.is_file() and "test" not in p.relative_to(root).parts))
    for extra in extra_files or []:
        if extra.is_file():
            files.append(extra.resolve())
    return sorted(set(files), key=lambda p: str(p))


def _rel_or_abs(path: Path, root: Path) -> str:
    try:
        return str(path.resolve().relative_to(root.resolve()))
    except ValueError:
        return str(path.resolve())


def build_manifest(
    *,
    dataset_path: Path = DEFAULT_INDEPENDENT_DATASET,
    engine_dir: Path = DEFAULT_ENGINE_DIR,
    prompts_dir: Path | None = DEFAULT_PROMPTS_DIR,
    extra_files: list[Path] | None = None,
    root: Path = REPO_ROOT,
) -> dict[str, Any]:
    if not dataset_path.is_file():
        raise FileNotFoundError(f"Independent dataset not found: {dataset_path}")

    entries: dict[str, str] = {}
    for file_path in collect_manifest_files(
        dataset_path=dataset_path,
        engine_dir=engine_dir,
        prompts_dir=prompts_dir,
        extra_files=extra_files,
        root=root,
    ):
        entries[_rel_or_abs(file_path, root)] = sha256_file(file_path)

    canonical = json.dumps(entries, sort_keys=True, separators=(",", ":")).encode("utf-8")
    manifest_hash = hashlib.sha256(canonical).hexdigest()

    return {
        "schema_version": 1,
        "created_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "dataset": _rel_or_abs(dataset_path, root),
        "manifest_hash": manifest_hash,
        "files": entries,
    }


def write_manifest(
    output_path: Path = DEFAULT_MANIFEST_PATH,
    **kwargs: Any,
) -> dict[str, Any]:
    manifest = build_manifest(**kwargs)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return manifest


def verify_manifest(
    manifest_path: Path = DEFAULT_MANIFEST_PATH,
    *,
    root: Path = REPO_ROOT,
) -> dict[str, Any]:
    """Verify every file recorded in the manifest matches its SHA-256 digest."""
    if not manifest_path.is_file():
        raise FileNotFoundError(
            f"Freeze manifest not found at {manifest_path}. Run `python -m evaluations.matched freeze` first."
        )
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    files = manifest.get("files")
    if not isinstance(files, dict) or not files:
        raise ValueError("Freeze manifest contains no files")

    mismatches: list[str] = []
    for rel_path, expected_hash in sorted(files.items()):
        p = Path(rel_path)
        full = p if p.is_absolute() else root / p
        if not full.is_file():
            mismatches.append(f"missing: {rel_path}")
            continue
        actual_hash = sha256_file(full)
        if actual_hash != expected_hash:
            mismatches.append(f"modified: {rel_path} (expected {expected_hash[:12]}, got {actual_hash[:12]})")

    canonical = json.dumps(files, sort_keys=True, separators=(",", ":")).encode("utf-8")
    recomputed = hashlib.sha256(canonical).hexdigest()
    if manifest.get("manifest_hash") != recomputed:
        mismatches.append("manifest_hash does not match files map")

    if mismatches:
        raise ValueError("Freeze manifest verification failed:\n" + "\n".join(mismatches))

    return manifest


def check_and_record_paid_run(
    manifest_hash: str,
    results_path: Path,
    *,
    resume: bool,
    lock_path: Path = DEFAULT_PAID_LOCK_PATH,
) -> None:
    """Prevent running a second paid evaluation against the same frozen manifest.

    Resuming the exact same results file is allowed when ``resume=True``.
    """
    resolved_out = str(results_path.resolve())
    records: dict[str, dict[str, Any]] = {}
    if lock_path.is_file():
        records = json.loads(lock_path.read_text(encoding="utf-8"))

    existing = records.get(manifest_hash)
    if existing is not None:
        if resume and existing.get("results_path") == resolved_out:
            return
        raise RuntimeError(
            f"Frozen independent manifest {manifest_hash[:12]} already has a paid run "
            f"recorded at {existing.get('results_path')}. Use --resume with the same --out "
            f"file to continue an interrupted run; starting a second paid run is refused."
        )

    records[manifest_hash] = {
        "results_path": resolved_out,
        "started_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.write_text(json.dumps(records, indent=2, sort_keys=True) + "\n", encoding="utf-8")
