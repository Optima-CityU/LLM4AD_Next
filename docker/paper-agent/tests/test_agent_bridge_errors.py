"""Structured native failure and additive historical journal regressions."""

import json
import sys
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_bridge_errors import _profile_secrets, make_error_detail, redact_error_text
from agent_bridge_history import legacy_error_annotations, read_native_session
from agent_bridge_server import create_app
from agent_bridge_store import BridgeStore


@pytest.mark.parametrize(
    "technical,status,category,code",
    [
        ("socket ECONNRESET", 502, "unknown", "connection_reset"),
        ("connect ECONNREFUSED", None, None, "connection_failed"),
        ("ETIMEDOUT", None, None, "timeout"),
        ("Retry later", 429, None, "rate_limit"),
        ("Unavailable", 529, "server_error", "overloaded"),
        ("Credentials rejected", 401, "authentication_failed", "authentication_failed"),
        ("Payment rejected", 402, "billing_error", "billing_error"),
        ("Unsupported field", 400, "invalid_request", "invalid_request"),
        ("prompt is too long", 400, "invalid_request", "context_length_exceeded"),
        ("Unknown native category", 500, "future-code", "unknown"),
        ("API Error: 499 upstream disconnected", None, None, "request_failed"),
        ("unsupported parameter timeout", None, "invalid_request", "invalid_request"),
        ("timeout ECONNRESET", 400, None, "invalid_request"),
        ("ECONNRESET", 401, None, "authentication_failed"),
        ("timeout", 429, None, "rate_limit"),
        ("Forbidden scope", 403, None, "permission_denied"),
    ],
)
def test_confirmed_failure_classification_preserves_native_metadata(
    technical, status, category, code
):
    """Structured evidence wins over incidental words in native diagnostics."""
    detail = make_error_detail(technical, http_status=status, sdk_error=category)
    assert detail["code"] == code
    assert detail["sdk_error"] == category
    assert detail["technical_detail"] == technical
    assert detail["occurred_at"] is None


def test_credentials_are_redacted_without_truncating_diagnostics():
    """Credentials disappear while long nonsecret evidence remains complete."""
    text = (
        'Authorization: Bearer header-secret\n{"x-api-key": "json-secret"}\n'
        "https://alice:password-secret@gateway.example/v1?api_key=query-secret&request_id=req-123\n"
        "opaque-secret\n" + "Useful detail\n" * 2000
    )
    sanitized = redact_error_text(text, secrets=("opaque-secret",))
    assert not any(
        secret in sanitized
        for secret in (
            "header-secret",
            "json-secret",
            "password-secret",
            "query-secret",
            "opaque-secret",
        )
    )
    assert sanitized.count("Useful detail\n") == 2000
    assert "gateway.example/v1" in sanitized and "request_id=req-123" in sanitized
    assert (
        make_error_detail(text, secrets=("opaque-secret",))["request_id"] == "req-123"
    )


def test_generic_credential_assignments_are_redacted_idempotently():
    """Header and JSON credentials remain safe after multiple projections."""
    text = '{"token":"token-value","secret":"secret-value"} token=plain-token secret: plain-secret'
    sanitized = redact_error_text(text)
    assert not any(
        value in sanitized
        for value in ("token-value", "secret-value", "plain-token", "plain-secret")
    )
    assert redact_error_text(sanitized) == sanitized


def test_profile_credentials_exclude_token_limits_and_other_noncredential_settings():
    """Known auth values remain private while useful token limits remain visible."""
    profile = {
        "env": {
            "AUTH_TOKEN": "private-auth-token",
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "32768",
            "TOKEN_BUDGET": "50000",
        },
        "headers": {"apiKey": "private-api-key"},
        "settings": {"keyboardLayout": "English"},
    }
    detail = make_error_detail(
        "Output limit 32768, budget 50000, keyboard English; private-auth-token private-api-key",
        secrets=_profile_secrets(profile),
    )
    assert "private-auth-token" not in detail["technical_detail"]
    assert "private-api-key" not in detail["technical_detail"]
    assert "32768" in detail["technical_detail"]
    assert "50000" in detail["technical_detail"]
    assert "English" in detail["technical_detail"]


def test_structured_finish_keeps_one_failure_and_real_partial_rows(tmp_path):
    """Only SDK-confirmed error rows merge into the owning terminal failure."""
    store = BridgeStore(tmp_path / "journal.sqlite3")
    store.ensure_session("session")
    store.accept("session", "turn", "Prompt")
    store.append(
        "session",
        "turn",
        {"type": "text_delta", "message_id": "good", "text": "Real partial"},
    )
    store.append(
        "session",
        "turn",
        {"type": "text_delta", "message_id": "bad", "text": "API Error: ECONNRESET"},
    )
    store.append("session", "turn", {"type": "sdk_error", "message_ids": ["bad"]})
    detail = make_error_detail(
        "socket ECONNRESET", sdk_error="unknown", http_status=502
    )
    event = store.finish("session", "turn", error_detail=detail)
    rows = store.snapshot("session")["messages"]
    assert [row["id"] for row in rows] == ["turn", "good", "turn:error"]
    canonical = rows[-1]
    assert canonical["error_detail"] == event["error_detail"]
    assert canonical["error_detail"]["occurred_at"] == canonical["created_at"]
    assert event["error_message_ids"] == ["bad"]
    store.finish("session", "turn", error_detail=detail)
    assert (
        len(
            [
                row
                for row in store.snapshot("session")["messages"]
                if row.get("kind") == "error"
            ]
        )
        == 1
    )
    assert (
        len(
            [
                row
                for row in store.events("session", 0)
                if row["type"] == "turn_finished"
            ]
        )
        == 1
    )


@pytest.mark.parametrize("cancelled", [False, True])
def test_recovered_or_cancelled_sdk_artifacts_are_not_terminal_errors(
    tmp_path, cancelled
):
    """Recovery and cancellation clear exact artifacts without a failure notice."""
    store = BridgeStore(tmp_path / "journal.sqlite3")
    store.ensure_session("session")
    store.accept("session", "turn", "Prompt")
    store.append(
        "session",
        "turn",
        {"type": "text_delta", "message_id": "bad", "text": "SDK artifact"},
    )
    store.append("session", "turn", {"type": "sdk_error", "message_ids": ["bad"]})
    if cancelled:
        store.cancel("session", "turn")
    event = store.finish(
        "session",
        "turn",
        error_detail=make_error_detail("499", http_status=499) if cancelled else None,
    )
    assert event["state"] == ("cancelled" if cancelled else "completed")
    assert "error_detail" not in event and "error" not in event
    assert not any(
        row.get("kind") == "error" or row["id"] == "bad"
        for row in store.snapshot("session")["messages"]
    )


def test_legacy_enrichment_is_imported_only_additive_and_one_shot(tmp_path):
    """Verified annotations preserve identity, original content and history state."""
    store = BridgeStore(tmp_path / "journal.sqlite3")
    message = {
        "id": "native:0",
        "native_message_id": "native",
        "role": "assistant",
        "kind": "text",
        "content": "Original diagnostic",
        "created_at": "2026-01-01T00:00:00Z",
    }
    store.ensure_session(
        "session", {"messages": [message], "native_session_id": "native-session"}
    )
    store.accept("session", "turn", "Prompt")
    store.append(
        "session",
        "turn",
        {
            "type": "message",
            "message": {
                "id": "live",
                "native_message_id": "live",
                "role": "assistant",
                "content": "Live output",
            },
        },
    )
    before = store.snapshot("session")
    calls = []

    def annotations(native_id, messages):
        calls.append((native_id, messages))
        return [
            {
                "id": "native:0",
                "native_message_id": "native",
                "kind": "error",
                "error_detail": make_error_detail(
                    "Original diagnostic",
                    sdk_error="unknown",
                    occurred_at=message["created_at"],
                    historical=True,
                ),
            },
            {
                "id": "live",
                "native_message_id": "live",
                "kind": "error",
                "error_detail": make_error_detail(
                    "Do not change live", historical=True
                ),
            },
        ]

    store.enrich_legacy_errors("session", annotations)
    reopened = BridgeStore(store.path)
    reopened.enrich_legacy_errors("session", annotations)
    after = reopened.snapshot("session")
    assert len(calls) == 1
    assert [row["id"] for row in calls[0][1]] == ["native:0"]
    for old, new in zip(before["messages"], after["messages"], strict=True):
        assert {k: v for k, v in new.items() if k not in {"error_detail", "kind"}} == {
            k: v for k, v in old.items() if k not in {"error_detail", "kind"}
        }
    assert after["messages"][0]["error_detail"]["historical"]
    assert "error_detail" not in after["messages"][-1]
    assert after["history_revision"] == before["history_revision"]
    assert after["cursor"] == before["cursor"]


@pytest.mark.asyncio
async def test_unreliable_history_is_attempted_once_per_process_and_retried_after_restart(
    tmp_path, monkeypatch
):
    """Temporary missing native evidence stays retryable without scanning every poll."""
    store = BridgeStore(tmp_path / ".agent-bridge/state.sqlite3")
    store.ensure_session(
        "session",
        {
            "native_session_id": "native-session",
            "messages": [
                {
                    "id": "native:0",
                    "native_message_id": "native",
                    "role": "assistant",
                    "kind": "text",
                    "content": "Original",
                },
            ],
        },
    )
    calls = []
    reliable = [False]

    def annotations(root, native_id, messages):
        calls.append(native_id)
        return (
            [
                {
                    "id": "native:0",
                    "native_message_id": "native",
                    "kind": "error",
                    "error_detail": make_error_detail("Original", historical=True),
                }
            ]
            if reliable[0]
            else None
        )

    monkeypatch.setattr("agent_bridge_server.legacy_error_annotations", annotations)
    first = create_app(tmp_path, "private-test")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=first),
        base_url="http://bridge",
        headers={"x-llm4ad-runtime-token": "private-test"},
    ) as client:
        for _ in range(3):
            assert (await client.get("/sessions/session")).status_code == 200
    assert calls == ["native-session"]
    assert not store.session("session")["legacy_errors_checked"]
    reliable[0] = True
    restarted = create_app(tmp_path, "private-test")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=restarted),
        base_url="http://bridge",
        headers={"x-llm4ad-runtime-token": "private-test"},
    ) as client:
        for _ in range(3):
            response = await client.get("/sessions/session")
            assert response.status_code == 200
    assert calls == ["native-session", "native-session"]
    assert response.json()["messages"][0]["error_detail"]["historical"]
    assert store.session("session")["legacy_errors_checked"]


@pytest.mark.asyncio
async def test_native_error_wrapper_preserves_tool_input_beside_sanitized_error_text(
    tmp_path,
):
    """Wrapper error flags do not turn a sibling native tool block into an error."""
    native_id, user_id, assistant_id = (str(uuid4()) for _ in range(3))
    tool_input = {
        "file_path": "source.md",
        "example": "Authorization: Bearer example-value",
    }
    diagnostic = "Authorization: Bearer actual-api-secret"
    rows = [
        {
            "type": "user",
            "uuid": user_id,
            "sessionId": native_id,
            "parentUuid": None,
            "message": {"role": "user", "content": "Prompt"},
        },
        {
            "type": "assistant",
            "uuid": assistant_id,
            "sessionId": native_id,
            "parentUuid": user_id,
            "error": "unknown",
            "isApiErrorMessage": True,
            "message": {
                "role": "assistant",
                "content": [
                    {
                        "type": "tool_use",
                        "id": "read-tool",
                        "name": "Read",
                        "input": tool_input,
                    },
                    {"type": "text", "text": diagnostic},
                ],
            },
        },
    ]
    native = tmp_path / ".cloudcli/.claude/projects/-workspace" / f"{native_id}.jsonl"
    native.parent.mkdir(parents=True)
    original = ("\n".join(json.dumps(row) for row in rows) + "\n").encode()
    native.write_bytes(original)
    legacy = read_native_session(tmp_path / ".cloudcli/.claude", native_id)
    assert not legacy.get("warnings")
    tool = next(row for row in legacy["messages"] if row.get("kind") == "tool_use")
    assert tool["error"] == "unknown" and "error_detail" not in tool
    store = BridgeStore(tmp_path / ".agent-bridge/state.sqlite3")
    store.ensure_session("session", legacy)
    with store.connect() as db:
        stored_tool = db.execute(
            "SELECT payload FROM messages WHERE session_id=? AND id=?",
            ("session", tool["id"]),
        ).fetchone()[0]
        for message in legacy["messages"]:
            store._event(db, "session", {"type": "message", "message": message})

    def verify(snapshot):
        public_tool = next(
            row for row in snapshot["messages"] if row["id"] == tool["id"]
        )
        assert public_tool["input"] == tool_input
        assert "error_detail" not in public_tool
        error = next(row for row in snapshot["messages"] if row.get("kind") == "error")
        assert "actual-api-secret" not in json.dumps(error)
        assert "[redacted]" in error["content"]

    verify(store.snapshot("session"))
    replay = {"messages": [event["message"] for event in store.events("session", 0)]}
    verify(replay)
    app = create_app(tmp_path, "private-test")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://bridge",
        headers={"x-llm4ad-runtime-token": "private-test"},
    ) as client:
        verify((await client.get("/sessions/session")).json())
    with store.connect() as db:
        assert (
            db.execute(
                "SELECT payload FROM messages WHERE session_id=? AND id=?",
                ("session", tool["id"]),
            ).fetchone()[0]
            == stored_tool
        )
    assert native.read_bytes() == original


@pytest.mark.asyncio
async def test_confirmed_historical_errors_have_a_safe_public_projection_without_raw_rewrites(
    tmp_path,
):
    """Snapshot, replay and SSE sanitize only verified errors; native/DB bytes stay intact."""
    native_id, user_id, error_id, normal_id = (str(uuid4()) for _ in range(4))
    diagnostic = 'Authorization: Bearer header-private\n{"secret":"json-private"}\nhttps://alice:password-private@gateway.example/v1?api_key=query-private&request_id=req-old\nopaque-profile-private'
    ordinary = "Example code: Authorization: Bearer example-value; API Error: 499"
    native = tmp_path / ".cloudcli/.claude/projects/-workspace" / f"{native_id}.jsonl"
    native.parent.mkdir(parents=True)
    rows = [
        {
            "type": "user",
            "uuid": user_id,
            "sessionId": native_id,
            "parentUuid": None,
            "message": {"role": "user", "content": "Prompt"},
        },
        {
            "type": "assistant",
            "uuid": error_id,
            "sessionId": native_id,
            "parentUuid": user_id,
            "timestamp": "2026-01-01T00:00:00Z",
            "error": "unknown",
            "isApiErrorMessage": True,
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": diagnostic}],
            },
        },
        {
            "type": "assistant",
            "uuid": normal_id,
            "sessionId": native_id,
            "parentUuid": error_id,
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": ordinary}],
            },
        },
    ]
    original_native = ("\n".join(json.dumps(row) for row in rows) + "\n").encode()
    native.write_bytes(original_native)
    legacy = read_native_session(tmp_path / ".cloudcli/.claude", native_id)
    assert not legacy.get("warnings")
    imported_error = next(
        row for row in legacy["messages"] if row.get("native_message_id") == error_id
    )
    for key in ("error_detail", "error", "isApiErrorMessage", "is_api_error_message"):
        imported_error.pop(key, None)
    imported_error["kind"] = "text"
    imported_error["raw_content"] = {"text": diagnostic, "error": "token=raw-private"}
    store = BridgeStore(tmp_path / ".agent-bridge/state.sqlite3")
    store.ensure_session("session", legacy)
    store.configure("session", {"env": {"AUTH_TOKEN": "opaque-profile-private"}})
    with store.connect() as db:
        original_payload = db.execute(
            "SELECT payload FROM messages WHERE id=?", (imported_error["id"],)
        ).fetchone()[0]
        old_event = store._event(
            db, "session", {"type": "message", "message": dict(imported_error)}
        )
    store.enrich_legacy_errors(
        "session",
        lambda identity, messages: legacy_error_annotations(
            tmp_path, identity, messages
        ),
    )
    private_values = (
        "header-private",
        "json-private",
        "password-private",
        "query-private",
        "opaque-profile-private",
        "raw-private",
    )

    def verify(snapshot):
        error = next(
            row
            for row in snapshot["messages"]
            if row.get("native_message_id") == error_id
        )
        assert error["kind"] == "error" and error["error_detail"]["historical"]
        assert error["error_detail"]["occurred_at"] == "2026-01-01T00:00:00Z"
        assert not any(secret in json.dumps(error) for secret in private_values)
        assert (
            next(
                row
                for row in snapshot["messages"]
                if row.get("native_message_id") == normal_id
            )["content"]
            == ordinary
        )

    verify(store.snapshot("session"))
    replay = store.events("session", old_event["seq"] - 1)
    assert not any(secret in json.dumps(replay) for secret in private_values)
    app = create_app(tmp_path, "private-test")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://bridge",
        headers={"x-llm4ad-runtime-token": "private-test"},
    ) as client:
        verify((await client.get("/sessions/session")).json())
    endpoint = next(
        route.endpoint
        for route in app.routes
        if getattr(route, "path", "") == "/sessions/{session_id}/events"
    )
    response = await endpoint("session", after=None)
    stream = response.body_iterator
    frame = await anext(stream)
    verify(
        json.loads(
            next(line[6:] for line in frame.splitlines() if line.startswith("data: "))
        )
    )
    await stream.aclose()
    with store.connect() as db:
        persisted = json.loads(
            db.execute(
                "SELECT payload FROM messages WHERE id=?", (imported_error["id"],)
            ).fetchone()[0]
        )
    old = json.loads(original_payload)
    assert persisted["content"] == old["content"] == diagnostic
    assert persisted["raw_content"] == old["raw_content"]
    assert native.read_bytes() == original_native
    assert store.snapshot("session")["history_revision"] == 0
    assert store.snapshot("session")["cursor"] == old_event["seq"]
