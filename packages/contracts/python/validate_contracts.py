"""Cross-language JSON Schema (Draft 2020-12) contract validator for Python."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource

ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = ROOT / "schemas"
FIXTURES_DIR = ROOT / "fixtures"
STATE_MACHINES_DIR = ROOT / "state-machines"


def load_registry() -> tuple[Registry, dict[str, dict]]:
    resources = []
    schemas: dict[str, dict] = {}
    for path in sorted(SCHEMAS_DIR.glob("*.schema.json")):
        schema = json.loads(path.read_text(encoding="utf-8"))
        Draft202012Validator.check_schema(schema)
        schema_id = schema["$id"]
        schemas[schema_id] = schema
        resources.append((schema_id, Resource.from_contents(schema)))
    return Registry().with_resources(resources), schemas


def validate_state_machines() -> int:
    files = sorted(STATE_MACHINES_DIR.glob("*.state-machine.json"))
    for path in files:
        sm = json.loads(path.read_text(encoding="utf-8"))
        states = set(sm["transitions"].keys())
        if sm["initial"] not in states:
            raise AssertionError(f"{path.name}: initial state {sm['initial']} missing")
        for src, targets in sm["transitions"].items():
            for dst in targets:
                if dst not in states:
                    raise AssertionError(f"{path.name}: unknown target {src} -> {dst}")
    return len(files)


def main() -> int:
    registry, schemas = load_registry()
    print(f"[PY] Validated {len(schemas)} JSON Schemas (Draft 2020-12).")

    sm_count = validate_state_machines()
    print(f"[PY] Verified {sm_count} state machines.")

    manifest = json.loads((FIXTURES_DIR / "manifest.json").read_text(encoding="utf-8"))
    format_checker = FormatChecker()
    passed = 0
    for case in manifest["cases"]:
        schema = schemas[case["schema_id"]]
        validator = Draft202012Validator(schema, registry=registry, format_checker=format_checker)
        errors = list(validator.iter_errors(case["payload"]))
        is_valid = len(errors) == 0
        if is_valid != case["expect_valid"]:
            msgs = [e.message for e in errors]
            print(
                f"[PY] FAIL fixture '{case['name']}': expected valid={case['expect_valid']}, got {is_valid} errors={msgs}",
                file=sys.stderr,
            )
            return 1
        passed += 1

    print(f"[PY] OK: {passed}/{len(manifest['cases'])} contract fixture checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
