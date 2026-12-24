"""JSON Schema contract loading and strict validation."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource


class ContractValidator:
    """Validates requests and responses against packages/contracts/schemas."""

    def __init__(self, schemas_dir: Path) -> None:
        self.schemas_dir = schemas_dir
        self._schemas: dict[str, dict[str, Any]] = {}
        resources: list[tuple[str, Resource[Any]]] = []

        for path in sorted(schemas_dir.glob("*.schema.json")):
            data = json.loads(path.read_text(encoding="utf-8"))
            schema_id = data.get("$id", path.name)
            self._schemas[path.name] = data
            resource = Resource.from_contents(data)
            resources.append((schema_id, resource))
            resources.append((path.name, resource))

        self._registry: Registry[Any] = Registry().with_resources(resources)
        self._format_checker = FormatChecker()
        self._validators: dict[str, Draft202012Validator] = {}

    def _get_validator(self, schema_filename: str) -> Draft202012Validator:
        if schema_filename not in self._validators:
            schema = self._schemas[schema_filename]
            self._validators[schema_filename] = Draft202012Validator(
                schema=schema,
                registry=self._registry,
                format_checker=self._format_checker,
            )
        return self._validators[schema_filename]

    def validate_request(self, payload: Any) -> list[str]:
        return self._collect_errors("investigation-execute-request.schema.json", payload)

    def validate_response(self, payload: Any) -> list[str]:
        return self._collect_errors("investigation-response.schema.json", payload)

    def _collect_errors(self, schema_filename: str, payload: Any) -> list[str]:
        validator = self._get_validator(schema_filename)
        errors = sorted(validator.iter_errors(payload), key=lambda e: list(e.path))
        formatted: list[str] = []
        for err in errors:
            loc = ".".join(str(p) for p in err.path) or "<root>"
            formatted.append(f"{loc}: {err.message}")
        return formatted
