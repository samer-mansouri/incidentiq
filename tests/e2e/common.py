#!/usr/bin/env python3
"""Shared HTTP, auth, and environment helpers for E2E and performance suites."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parents[2]
DEMO_PROJECT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
ALEX_DEMO_EMAIL = "alex.demo@example.invalid"
DEMO_PRODUCT_ID = "22222222-2222-4222-8222-222222222201"


def load_env_defaults() -> dict[str, str]:
    """Load key=value pairs from .env (if present) or .env.example without mutating os.environ."""
    merged: dict[str, str] = {}
    for candidate in (ROOT_DIR / ".env.example", ROOT_DIR / ".env"):
        if not candidate.is_file():
            continue
        for raw_line in candidate.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            merged[key.strip()] = val.strip().strip('"').strip("'")
    for k, v in os.environ.items():
        merged[k] = v
    return merged


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_hs256_jwt(payload: dict[str, Any], secret: str, ttl_seconds: int = 900) -> str:
    now = int(time.time())
    claims = {**payload, "iat": now, "exp": now + ttl_seconds}
    header_b64 = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    body_b64 = _b64url(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header_b64}.{body_b64}".encode("ascii")
    sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    return f"{header_b64}.{body_b64}.{_b64url(sig)}"


def http_request(
    method: str,
    url: str,
    body: Any = None,
    headers: dict[str, str] | None = None,
    timeout: float = 15.0,
) -> tuple[int, dict[str, str], str]:
    req_headers = dict(headers or {})
    data: bytes | None = None
    if body is not None:
        if isinstance(body, (bytes, bytearray)):
            data = bytes(body)
        elif isinstance(body, str):
            data = body.encode("utf-8")
        else:
            data = json.dumps(body).encode("utf-8")
            req_headers.setdefault("content-type", "application/json")

    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, raw
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        return err.code, {k.lower(): v for k, v in err.headers.items()}, raw


def http_json(
    method: str,
    url: str,
    body: Any = None,
    headers: dict[str, str] | None = None,
    timeout: float = 15.0,
) -> tuple[int, Any]:
    status, _resp_headers, raw = http_request(method, url, body=body, headers=headers, timeout=timeout)
    if not raw.strip():
        return status, None
    try:
        return status, json.loads(raw)
    except json.JSONDecodeError:
        return status, raw


def api_login(api_url: str, email: str, password: str) -> str:
    status, data = http_json("POST", f"{api_url}/api/v1/auth/login", {"email": email, "password": password})
    if status != 200 or not isinstance(data, dict) or "access_token" not in data:
        raise RuntimeError(f"Login failed for {email}: HTTP {status} {data}")
    return str(data["access_token"])


def build_otlp_logs_payload(
    service_name: str,
    records: list[dict[str, Any]],
) -> dict[str, Any]:
    now_ns = time.time_ns()
    log_records = []
    for idx, rec in enumerate(records):
        attrs = [
            {"key": k, "value": {"stringValue": str(v)}}
            for k, v in rec.get("attributes", {}).items()
        ]
        log_records.append(
            {
                "timeUnixNano": str(now_ns + idx * 1_000_000),
                "severityNumber": rec.get("severity_number", 17),
                "severityText": rec.get("severity_text", "ERROR"),
                "body": {"stringValue": rec["message"]},
                "attributes": attrs,
            }
        )
    return {
        "resourceLogs": [
            {
                "resource": {
                    "attributes": [
                        {"key": "service.name", "value": {"stringValue": service_name}},
                        {"key": "deployment.environment", "value": {"stringValue": "simulation"}},
                    ]
                },
                "scopeLogs": [{"scope": {"name": "incidentiq.e2e"}, "logRecords": log_records}],
            }
        ]
    }
