"""Internal service JWT (HS256) authentication helpers."""

from __future__ import annotations

import datetime as dt
from dataclasses import dataclass
from typing import Any

import jwt
from flask import Request


class AuthError(Exception):
    """Authentication or authorization failure mapped to 401/403 ApiError."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


@dataclass(frozen=True)
class ServiceIdentity:
    subject: str
    issuer: str | None
    claims: dict[str, Any]


_ALLOWED_ROLES = {"internal_service", "platform-api", "service"}
_REQUIRED_SCOPE = "investigations:execute"


def authenticate_internal_request(request: Request, secret: str, scope: str = _REQUIRED_SCOPE) -> ServiceIdentity:
    """Verify short-lived HS256 internal service JWT.

    Returns 401 for missing/malformed/expired/invalid-signature tokens.
    Returns 403 for valid tokens lacking required audience/role/scope.
    """
    if not secret:
        raise AuthError(500, "AUTH_MISCONFIGURED", "Internal service JWT secret is not configured.")

    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        raise AuthError(401, "UNAUTHORIZED", "Missing or malformed Bearer authorization header.")

    token = auth_header[len("Bearer "):].strip()
    if not token:
        raise AuthError(401, "UNAUTHORIZED", "Empty Bearer token.")

    try:
        claims = jwt.decode(
            token,
            secret,
            algorithms=["HS256"],
            options={
                "require": ["exp", "sub"],
                "verify_aud": False,
            },
        )
    except jwt.ExpiredSignatureError as exc:
        raise AuthError(401, "TOKEN_EXPIRED", "Internal service token has expired.") from exc
    except jwt.InvalidTokenError as exc:
        raise AuthError(401, "INVALID_TOKEN", f"Invalid internal service token: {exc}") from exc

    # Authorization checks (403 Forbidden) on valid JWTs
    # A missing claim is refused like a wrong one: a token that names no audience was not issued for this service.
    aud = claims.get("aud")
    if aud != "ai-engine" and not (isinstance(aud, list) and "ai-engine" in aud):
        raise AuthError(403, "FORBIDDEN", "Token audience is not permitted for ai-engine.")

    if claims.get("role") not in _ALLOWED_ROLES:
        raise AuthError(403, "FORBIDDEN", "Token role is not permitted for internal execution.")

    granted = claims.get("scope")
    if scope not in (granted.split() if isinstance(granted, str) else []):
        raise AuthError(403, "FORBIDDEN", f"Token lacks required {scope} scope.")

    return ServiceIdentity(
        subject=str(claims["sub"]),
        issuer=claims.get("iss"),
        claims=claims,
    )


def sign_internal_service_jwt(
    secret: str,
    *,
    subject: str = "ai-engine",
    issuer: str = "incidentiq-ai-engine",
    audience: str = "platform-api",
    scope: str = "investigations:context:read knowledge:search",
    ttl_seconds: int = 120,
) -> str:
    """Create a short-lived HS256 JWT for calling NestJS /internal/v1/* endpoints."""
    if not secret:
        raise AuthError(500, "AUTH_MISCONFIGURED", "Internal service JWT secret is not configured.")
    now = dt.datetime.now(dt.timezone.utc)
    payload: dict[str, Any] = {
        "sub": subject,
        "iss": issuer,
        "aud": audience,
        "role": "internal_service",
        "scope": scope,
        "iat": now,
        "exp": now + dt.timedelta(seconds=max(10, ttl_seconds)),
    }
    return jwt.encode(payload, secret, algorithm="HS256")
