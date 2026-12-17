"""Sanitized diagnostics for confirmed native execution failures only.

Callers must establish failure from SDK metadata or a raised exception before
using this module. Ordinary conversation text is never an error detector.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from urllib.parse import unquote

_SOURCES = {"provider", "runtime", "tool", "transport", "platform"}
_CATEGORIES = {
    "authentication_failed": "authentication_failed",
    "billing_error": "billing_error",
    "rate_limit": "rate_limit",
    "invalid_request": "invalid_request",
    "server_error": "request_failed",
}
_CREDENTIAL_NAME = (
    r"authorization|proxy-authorization|x-api-key|api[-_]?key|x-auth-token|"
    r"access[-_]?token|auth[-_]?token|password|passwd|client[-_]?secret|token|secret"
)
_HEADERS = re.compile(
    rf"(?i)([\"']?(?:{_CREDENTIAL_NAME})[\"']?\s*[:=]\s*)"
    r"(?:\"[^\"\r\n]*\"|'[^'\r\n]*'|\[redacted\]|(?:Bearer|Basic)\s+[^\s,;\"'<>}\]]+|[^\s,;\"'<>}\]]+)",
)
_QUERY = re.compile(r"([?&#])([^=&#\s\"'<>()]+)=([^&#\s\"'<>()]*)")
_QUERY_KEYS = {
    "key",
    "apikey",
    "api_key",
    "api-key",
    "authorization",
    "auth",
    "token",
    "access_token",
    "auth_token",
    "password",
    "passwd",
    "secret",
    "client_secret",
    "signature",
    "sig",
    "credential",
    "x-amz-signature",
    "x-amz-credential",
    "x-amz-security-token",
    "x-goog-signature",
    "x-goog-credential",
}
_STATUS = re.compile(
    r"(?i)(?:HTTP(?:/\d(?:\.\d)?)?\s+|(?:api\s*error|status(?:_code)?)\s*[:=]?\s*)([1-5]\d{2})\b"
)
_REQUEST_ID = re.compile(
    r"(?i)(?:x-request-id|request[_ -]?id)[\"']?\s*[:=]\s*[\"']?([a-z0-9][a-z0-9_.:-]*)"
)


def redact_error_text(text: str, secrets: Iterable[str] = ()) -> str:
    """Redact credentials while retaining full useful diagnostic text.

    Args:
        text: Confirmed diagnostic to sanitize, without truncation.
        secrets: Known private values from the accepted execution profile.

    Returns:
        Text with credential values replaced and nonsecret evidence preserved.
    """
    sanitized = str(text)
    for secret in sorted(
        {value for value in secrets if isinstance(value, str) and value},
        key=len,
        reverse=True,
    ):
        sanitized = sanitized.replace(secret, "[redacted]")
    sanitized = re.sub(
        r"(?i)(\b[a-z][a-z0-9+.-]*://)[^/\s@]+@", r"\1[redacted]@", sanitized
    )

    def query(match):
        key = unquote(match[2]).lower()
        sensitive = key in _QUERY_KEYS or key.endswith(
            ("_token", "-token", "_secret", "-secret")
        )
        return f"{match[1]}{match[2]}=[redacted]" if sensitive else match[0]

    sanitized = _QUERY.sub(query, sanitized)
    return _HEADERS.sub(lambda match: f"{match[1]}[redacted]", sanitized)


def make_error_detail(
    technical_detail: str = "",
    *,
    sdk_error: str | None = None,
    http_status: int | None = None,
    source: str = "provider",
    occurred_at: str | None = None,
    historical: bool = False,
    secrets: Iterable[str] = (),
) -> dict:
    """Normalize a confirmed failure without inventing causes or identifiers.

    Args:
        technical_detail: Full original diagnostics from a confirmed failure.
        sdk_error: Native SDK category, including an unknown future value.
        http_status: Actual terminal API status when available.
        source: Layer that established the failure.
        occurred_at: Original occurrence time, or None when unavailable.
        historical: Whether this is a restored native historical error.
        secrets: Private values to redact from all public diagnostics.

    Returns:
        The additive public error detail contract.
    """
    secrets = tuple(secrets)
    text = redact_error_text(technical_detail, secrets)
    category = redact_error_text(sdk_error, secrets) if sdk_error else None
    source = source if source in _SOURCES else "runtime"
    if (
        isinstance(http_status, bool)
        or not isinstance(http_status, int)
        or not 100 <= http_status <= 599
    ):
        status = _STATUS.search(text) if source == "provider" else None
        http_status = int(status[1]) if status else None
    context_limit = bool(
        re.search(
            r"(?i)context_length_exceeded|maximum context length|prompt is too long|context window exceeded",
            text,
        )
    )
    statuses = {
        400: "invalid_request",
        401: "authentication_failed",
        402: "billing_error",
        403: "permission_denied",
        404: "invalid_request",
        408: "timeout",
        413: "invalid_request",
        422: "invalid_request",
        429: "rate_limit",
        503: "overloaded",
        504: "timeout",
        529: "overloaded",
    }
    code = _CATEGORIES.get(category, "unknown")
    if category not in {None, "unknown", *_CATEGORIES}:
        code = "unknown"
    elif source == "tool":
        code = "tool_failed"
    elif category in {
        "authentication_failed",
        "billing_error",
        "rate_limit",
        "invalid_request",
    }:
        if category == "invalid_request" and context_limit:
            code = "context_length_exceeded"
    elif http_status in statuses:
        code = (
            "context_length_exceeded"
            if context_limit and http_status in {400, 413, 422}
            else statuses[http_status]
        )
    else:
        if context_limit:
            code = "context_length_exceeded"
        elif re.search(r"\bECONNRESET\b|connection reset", text, re.I):
            code = "connection_reset"
        elif re.search(
            r"\bETIMEDOUT\b|\bTimeoutError\b|\b(?:request|connection) timed out\b",
            text,
            re.I,
        ):
            code = "timeout"
        elif re.search(
            r"\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|connection refused|connection failed|failed to connect",
            text,
            re.I,
        ):
            code = "connection_failed"
        elif source == "runtime":
            code = "runtime_failed"
        elif (
            http_status is not None
            or category == "server_error"
            or source in {"transport", "platform"}
        ):
            code = "request_failed"
    request = _REQUEST_ID.search(text)
    return {
        "code": code,
        "source": source,
        "occurred_at": occurred_at,
        "technical_detail": text,
        "http_status": http_status,
        "request_id": request[1] if request else None,
        "sdk_error": category,
        "retryable": code
        in {
            "connection_reset",
            "connection_failed",
            "timeout",
            "rate_limit",
            "overloaded",
            "runtime_unavailable",
            "runtime_failed",
            "response_parse_failed",
            "request_failed",
        },
        "historical": historical,
    }


class AgentExecutionError(RuntimeError):
    """Carry structured terminal detail and exact SDK error message identities.

    Args:
        detail: Sanitized public error detail produced by make_error_detail.
        message_ids: Confirmed SDK error row identities, never content matches.
    """

    def __init__(self, detail: dict, *, message_ids: Iterable[str] = ()):
        """Keep the sanitized failure and confirmed SDK identities together."""
        self.detail = dict(detail)
        self.message_ids = tuple(dict.fromkeys(message_ids))
        super().__init__(
            self.detail.get("technical_detail") or "Agent execution failed"
        )


def _profile_secrets(profile: dict) -> tuple[str, ...]:
    """Collect private scalar credentials from nested accepted configuration."""
    secrets = []

    def credential_field(key):
        name = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(key)).lower()
        name = re.sub(r"[^a-z0-9]+", "_", name).strip("_")
        return (
            name
            in {
                "auth",
                "key",
                "apikey",
                "api_key",
                "private_key",
                "secret_key",
                "access_key",
            }
            or name.endswith(
                (
                    "_api_key",
                    "_private_key",
                    "_secret_key",
                    "_access_key",
                )
            )
            or name.split("_")[-1]
            in {
                "token",
                "secret",
                "password",
                "passwd",
                "authorization",
            }
        )

    def visit(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if isinstance(child, str) and credential_field(key):
                    secrets.append(child)
                elif isinstance(child, (dict, list)):
                    visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)

    visit(profile)
    return tuple(secret for secret in secrets if secret)
