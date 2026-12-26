"""Schema definitions, loader, and validation for matched-comparison datasets."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from evaluations.matched import CATEGORIES, DIFFICULTIES, SERVICES

MATCHED_DATASETS_DIR = Path(__file__).resolve().parent.parent / "datasets" / "matched"
INJECTOR_TYPES: frozenset[str] = frozenset({"controller", "container", "toxiproxy", "postgres"})
ALLOWED_SCENARIOS: frozenset[str] = frozenset({f"S{i:02d}" for i in range(18)})

CONTROLLER_ALLOWED_SERVICES: dict[str, frozenset[str]] = {
    "S00": frozenset({"payment", "inventory", "order", "auth", "gateway", "collector"}),
    "S01": frozenset({"payment"}),
    "S02": frozenset({"inventory"}),
    "S03": frozenset({"inventory", "order"}),
    "S04": frozenset({"inventory", "order"}),
    "S05": frozenset({"auth"}),
    "S06": frozenset({"inventory"}),
    "S07": frozenset({"inventory"}),
    "S08": frozenset({"order"}),
    "S09": frozenset({"payment", "inventory", "order", "auth"}),
    "S10": frozenset({"payment", "inventory", "order", "auth", "gateway", "collector"}),
    "S11": frozenset({"order"}),
    "S12": frozenset({"inventory"}),
    "S13": frozenset({"payment"}),
    "S14": frozenset({"payment"}),
    "S15": frozenset({"payment"}),
    "S16": frozenset({"payment", "auth"}),
    "S17": frozenset({"inventory", "order"}),
}

REQUIRED_INDEPENDENT_SCENARIOS: frozenset[str] = frozenset({f"S{i:02d}" for i in range(1, 18)})


@dataclass(frozen=True)
class FaultSpec:
    injector: str
    service: str
    params: dict[str, Any]
    duration_seconds: int = 65


@dataclass(frozen=True)
class ChangeSpec:
    service: str
    kind: str  # deploy | rollback | config
    revision: str
    previous_revision: str | None
    change_summary: str
    offset_seconds: int = -120
    status: str = "succeeded"
    config_changes: tuple[dict[str, str | None], ...] = ()
    distractor: bool = False


@dataclass(frozen=True)
class ExpectedCause:
    category: str
    service: str
    accepted: tuple[dict[str, str], ...] = ()


@dataclass(frozen=True)
class ExpectedOutcome:
    incident: bool
    causes: tuple[ExpectedCause, ...]
    abstain: bool


@dataclass(frozen=True)
class MatchedCase:
    case_id: str
    seed: int
    workload: dict[str, Any]
    faults: tuple[FaultSpec, ...]
    changes: tuple[ChangeSpec, ...]
    expected: ExpectedOutcome
    relevant_docs: tuple[str, ...]
    label_note: str
    difficulty: str
    tags: tuple[str, ...] = ()


@dataclass(frozen=True)
class MatchedDataset:
    dataset_version: str
    split: str
    description: str
    cases: tuple[MatchedCase, ...]


def resolve_matched_dataset_path(split_or_path: str | Path) -> Path:
    candidate = Path(split_or_path)
    if candidate.is_file():
        return candidate
    named = MATCHED_DATASETS_DIR / f"{split_or_path}.json"
    if named.is_file():
        return named
    raise FileNotFoundError(f"Matched dataset not found: {split_or_path}")


def _validate_workload(case_id: str, workload: Any) -> None:
    if not isinstance(workload, dict):
        raise ValueError(f"{case_id}: workload must be an object")
    rps = workload.get("target_rps")
    if not isinstance(rps, (int, float)) or isinstance(rps, bool) or not (1 <= rps <= 30):
        raise ValueError(f"{case_id}: workload.target_rps must be in [1, 30]")
    mix = workload.get("mix")
    if not isinstance(mix, dict):
        raise ValueError(f"{case_id}: workload.mix must be an object")
    keys = {"browse", "auth", "checkout", "order_lookup"}
    if set(mix.keys()) != keys:
        raise ValueError(f"{case_id}: workload.mix must contain exactly {sorted(keys)}")
    total = sum(float(mix[k]) for k in keys)
    if not (0.99 <= total <= 1.01):
        raise ValueError(f"{case_id}: workload.mix must sum to 1.0 (got {total})")
    baseline = workload.get("baseline_seconds", 30)
    if not isinstance(baseline, int) or baseline < 0 or baseline > 180:
        raise ValueError(f"{case_id}: workload.baseline_seconds must be int in [0, 180]")
    hold = workload.get("hold_seconds", 65)
    if not isinstance(hold, int) or hold < 5 or hold > 180:
        raise ValueError(f"{case_id}: workload.hold_seconds must be int in [5, 180]")


def _validate_fault(case_id: str, fault: Any) -> FaultSpec:
    if not isinstance(fault, dict):
        raise ValueError(f"{case_id}: fault must be an object")
    injector = fault.get("injector")
    if injector not in INJECTOR_TYPES:
        raise ValueError(f"{case_id}: invalid injector {injector!r}")
    service = fault.get("service")
    if service not in SERVICES:
        raise ValueError(f"{case_id}: invalid fault service {service!r} (must be sim-*)")
    params = fault.get("params") or {}
    if not isinstance(params, dict):
        raise ValueError(f"{case_id}: fault.params must be an object")
    duration = int(fault.get("duration_seconds", 65))
    if not (1 <= duration <= 300):
        raise ValueError(f"{case_id}: fault.duration_seconds must be in [1, 300]")

    if injector == "controller":
        scenario_id = params.get("scenario_id")
        if scenario_id not in ALLOWED_SCENARIOS:
            raise ValueError(f"{case_id}: invalid controller scenario_id {scenario_id!r}")
        short = service[4:]
        allowed = CONTROLLER_ALLOWED_SERVICES[scenario_id]
        if short not in allowed:
            raise ValueError(
                f"{case_id}: scenario {scenario_id} does not allow service {short!r} "
                f"(allowed: {sorted(allowed)})"
            )
    elif injector == "container":
        action = params.get("action")
        if action not in {"stop", "pause", "update_limits"}:
            raise ValueError(f"{case_id}: invalid container action {action!r}")
        if action == "update_limits" and not (params.get("cpus") or params.get("memory")):
            raise ValueError(f"{case_id}: container update_limits requires cpus or memory")
    elif injector == "toxiproxy":
        proxy = params.get("proxy")
        if proxy not in {"order_payment", "order_inventory", "gateway_order"}:
            raise ValueError(f"{case_id}: invalid toxiproxy proxy {proxy!r}")
        toxic = params.get("toxic_type", "latency")
        if toxic not in {"latency", "timeout"}:
            raise ValueError(f"{case_id}: invalid toxiproxy toxic_type {toxic!r}")
    elif injector == "postgres":
        mode = params.get("mode")
        if mode not in {"lock", "slow_query"}:
            raise ValueError(f"{case_id}: invalid postgres mode {mode!r}")

    return FaultSpec(injector=injector, service=service, params=dict(params), duration_seconds=duration)


def _validate_change(case_id: str, change: Any) -> ChangeSpec:
    if not isinstance(change, dict):
        raise ValueError(f"{case_id}: change must be an object")
    service = change.get("service")
    if service not in SERVICES:
        raise ValueError(f"{case_id}: invalid change service {service!r}")
    kind = change.get("kind")
    if kind not in {"deploy", "rollback", "config"}:
        raise ValueError(f"{case_id}: invalid change kind {kind!r}")
    revision = change.get("revision")
    if not isinstance(revision, str) or not revision.strip():
        raise ValueError(f"{case_id}: change.revision is required")
    summary = change.get("change_summary", "")
    if not isinstance(summary, str) or not summary.strip():
        raise ValueError(f"{case_id}: change.change_summary is required")
    status = change.get("status", "succeeded")
    if status not in {"started", "succeeded", "failed"}:
        raise ValueError(f"{case_id}: invalid change status {status!r}")
    offset = int(change.get("offset_seconds", -120))
    cfg_raw = change.get("config_changes") or []
    if not isinstance(cfg_raw, list):
        raise ValueError(f"{case_id}: change.config_changes must be a list")
    cfg = tuple(
        {"key": str(c["key"]), "before": c.get("before"), "after": c.get("after")}
        for c in cfg_raw
    )
    prev = change.get("previous_revision")
    return ChangeSpec(
        service=service,
        kind=kind,
        revision=revision.strip(),
        previous_revision=str(prev).strip() if prev else None,
        change_summary=summary.strip(),
        offset_seconds=offset,
        status=status,
        config_changes=cfg,
        distractor=bool(change.get("distractor", False)),
    )


def _validate_expected(case_id: str, expected: Any) -> ExpectedOutcome:
    if not isinstance(expected, dict):
        raise ValueError(f"{case_id}: expected must be an object")
    if not isinstance(expected.get("incident"), bool):
        raise ValueError(f"{case_id}: expected.incident must be boolean")
    if not isinstance(expected.get("abstain"), bool):
        raise ValueError(f"{case_id}: expected.abstain must be boolean")
    raw_causes = expected.get("causes")
    if not isinstance(raw_causes, list):
        raise ValueError(f"{case_id}: expected.causes must be a list")

    causes: list[ExpectedCause] = []
    for c in raw_causes:
        if not isinstance(c, dict):
            raise ValueError(f"{case_id}: each expected cause must be an object")
        cat = c.get("category")
        svc = c.get("service")
        if cat not in CATEGORIES:
            raise ValueError(f"{case_id}: invalid expected category {cat!r}")
        if svc not in SERVICES:
            raise ValueError(f"{case_id}: invalid expected service {svc!r}")
        accepted_raw = c.get("accepted") or []
        if not isinstance(accepted_raw, list):
            raise ValueError(f"{case_id}: accepted must be a list")
        accepted: list[dict[str, str]] = []
        for alt in accepted_raw:
            if not isinstance(alt, dict):
                raise ValueError(f"{case_id}: accepted entry must be an object")
            alt_cat = alt.get("category", cat)
            alt_svc = alt.get("service", svc)
            if alt_cat not in CATEGORIES:
                raise ValueError(f"{case_id}: invalid accepted category {alt_cat!r}")
            if alt_svc not in SERVICES:
                raise ValueError(f"{case_id}: invalid accepted service {alt_svc!r}")
            accepted.append({"category": alt_cat, "service": alt_svc})
        causes.append(ExpectedCause(category=cat, service=svc, accepted=tuple(accepted)))

    if expected["incident"] and not causes:
        raise ValueError(f"{case_id}: incident=true requires at least one expected cause")
    if not expected["incident"] and causes:
        raise ValueError(f"{case_id}: incident=false must have empty expected.causes")

    return ExpectedOutcome(
        incident=expected["incident"],
        causes=tuple(causes),
        abstain=expected["abstain"],
    )


def validate_matched_dataset(payload: dict[str, Any]) -> MatchedDataset:
    if not isinstance(payload, dict):
        raise ValueError("Dataset payload must be a JSON object")
    for req in ("dataset_version", "split", "cases"):
        if req not in payload or not payload[req]:
            raise ValueError(f"Dataset missing required field: {req}")

    raw_cases = payload["cases"]
    if not isinstance(raw_cases, list) or not raw_cases:
        raise ValueError("Dataset cases must be a non-empty list")

    seen_ids: set[str] = set()
    seen_seeds: set[int] = set()
    parsed: list[MatchedCase] = []

    for item in raw_cases:
        if not isinstance(item, dict):
            raise ValueError("Each case must be an object")
        for req in (
            "case_id",
            "seed",
            "workload",
            "faults",
            "changes",
            "expected",
            "relevant_docs",
            "label_note",
            "difficulty",
        ):
            if req not in item:
                raise ValueError(f"Case missing required field: {req}")

        case_id = str(item["case_id"]).strip()
        if not case_id or case_id in seen_ids:
            raise ValueError(f"Duplicate or empty case_id: {case_id!r}")
        seen_ids.add(case_id)

        seed = item["seed"]
        if not isinstance(seed, int) or isinstance(seed, bool):
            raise ValueError(f"{case_id}: seed must be an integer")
        if seed in seen_seeds:
            raise ValueError(f"{case_id}: duplicate seed {seed}")
        seen_seeds.add(seed)

        _validate_workload(case_id, item["workload"])
        faults = tuple(_validate_fault(case_id, f) for f in item["faults"])
        changes = tuple(_validate_change(case_id, c) for c in item["changes"])
        expected = _validate_expected(case_id, item["expected"])

        docs = item["relevant_docs"]
        if not isinstance(docs, list) or not all(isinstance(d, str) and d.strip() for d in docs):
            raise ValueError(f"{case_id}: relevant_docs must be a list of non-empty strings")

        label_note = str(item["label_note"]).strip()
        if not label_note:
            raise ValueError(f"{case_id}: label_note must be non-empty")

        difficulty = item["difficulty"]
        if difficulty not in DIFFICULTIES:
            raise ValueError(f"{case_id}: invalid difficulty {difficulty!r}")

        tags = tuple(str(t) for t in (item.get("tags") or []))
        parsed.append(
            MatchedCase(
                case_id=case_id,
                seed=seed,
                workload=dict(item["workload"]),
                faults=faults,
                changes=changes,
                expected=expected,
                relevant_docs=tuple(docs),
                label_note=label_note,
                difficulty=difficulty,
                tags=tags,
            )
        )

    return MatchedDataset(
        dataset_version=str(payload["dataset_version"]),
        split=str(payload["split"]),
        description=str(payload.get("description") or ""),
        cases=tuple(parsed),
    )


def load_matched_dataset(split_or_path: str | Path) -> MatchedDataset:
    path = resolve_matched_dataset_path(split_or_path)
    payload = json.loads(path.read_text(encoding="utf-8"))
    return validate_matched_dataset(payload)


def fault_parameter_signature(case: MatchedCase) -> tuple[Any, ...]:
    """Canonical signature of a case's fault configuration and load for disjointness checks."""
    fault_sigs = tuple(
        sorted(
            (f.injector, f.service, json.dumps(f.params, sort_keys=True))
            for f in case.faults
        )
    )
    return (case.workload.get("target_rps"), fault_sigs)


def validate_disjoint_matched_splits(*datasets: MatchedDataset) -> None:
    """Assert disjoint case_ids, seeds, and fault+load parameter signatures across splits."""
    seen_ids: dict[str, str] = {}
    seen_seeds: dict[int, str] = {}
    seen_params: dict[tuple[Any, ...], str] = {}

    for ds in datasets:
        for case in ds.cases:
            if case.case_id in seen_ids:
                raise ValueError(
                    f"case_id {case.case_id!r} appears in both {seen_ids[case.case_id]} and {ds.split}"
                )
            seen_ids[case.case_id] = ds.split

            if case.seed in seen_seeds:
                raise ValueError(
                    f"seed {case.seed} appears in both {seen_seeds[case.seed]} and {ds.split}"
                )
            seen_seeds[case.seed] = ds.split

            sig = fault_parameter_signature(case)
            if sig[1]:  # Only require unique non-empty fault parameter signatures
                if sig in seen_params:
                    raise ValueError(
                        f"fault parameter signature {sig} appears in both "
                        f"{seen_params[sig]} and {ds.split} ({case.case_id})"
                    )
                seen_params[sig] = ds.split
