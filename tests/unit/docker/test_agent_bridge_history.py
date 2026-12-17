"""Regression tests for workspace-owned legacy Claude conversation migration."""

from __future__ import annotations

import importlib.util
import json
import sqlite3
from copy import deepcopy
from pathlib import Path

import pytest

MODULE_PATH = Path(__file__).resolve().parents[3] / "docker/paper-agent/agent_bridge_history.py"
NATIVE_ID = "11111111-1111-4111-8111-111111111111"
APP_ID = "22222222-2222-4222-8222-222222222222"
USER_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
ERROR_UUID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
OTHER_UUID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
OLD_ERROR_UUID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
API_ERROR_TEXT = "API Error: Unable to connect to API (ECONNRESET)"


@pytest.fixture
def history(monkeypatch):
    """Load the standalone bridge utility without importing a runtime or SDK."""
    monkeypatch.syspath_prepend(str(MODULE_PATH.parent))
    spec = importlib.util.spec_from_file_location("agent_bridge_history", MODULE_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def row(identifier, role, content, parent=None, **extra):
    """Build a native row with stable identifiers and an unchanged timestamp."""
    return {
        "uuid": identifier,
        "parentUuid": parent,
        "sessionId": NATIVE_ID,
        "type": role,
        "timestamp": "2026-12-07T01:02:03.456Z",
        "message": {"role": role, "content": content},
        **extra,
    }


def transcript(workspace, rows, native_id=NATIVE_ID):
    """Write the real legacy config layout using the container's project key."""
    path = workspace / ".cloudcli/.claude/projects/-workspace" / f"{native_id}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(item) + "\n" for item in rows), encoding="utf-8")
    return path


def legacy_db(
    workspace, *, native_id=NATIVE_ID, jsonl_path=None, old_schema=False, provider="claude"
):
    """Create only the legacy schema needed for migration, plus secret bait."""
    database = workspace / ".cloudcli/auth.db"
    database.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(database) as connection:
        mapping = "" if old_schema else ", provider_session_id TEXT"
        connection.execute(
            f"CREATE TABLE sessions (session_id TEXT PRIMARY KEY, provider TEXT, project_path TEXT, jsonl_path TEXT{mapping})"
        )
        values = [NATIVE_ID if old_schema else APP_ID, provider, "/workspace", jsonl_path]
        if not old_schema:
            values.append(native_id)
        connection.execute(f"INSERT INTO sessions VALUES ({','.join('?' for _ in values)})", values)
        connection.execute(
            "CREATE TABLE session_drafts (user_id INTEGER, draft_scope TEXT, draft_text TEXT, updated_at TEXT)"
        )
        connection.execute(
            "INSERT INTO session_drafts VALUES (1, ?, ?, '2026-12-07 01:02:03')",
            (NATIVE_ID if old_schema else APP_ID, "  unfinished draft\n"),
        )
        connection.execute("CREATE TABLE credentials (api_key TEXT)")
        connection.execute("INSERT INTO credentials VALUES ('never-expose-this-secret')")
    return database


def contents(result):
    """Return text contents without treating tool result content as user input."""
    return [message["content"] for message in result["messages"] if message.get("kind") == "text"]


def native_error(identifier=ERROR_UUID, parent=USER_UUID, **metadata):
    """Build the confirmed synthetic API error shape observed in native history."""
    item = row(
        identifier,
        "assistant",
        [{"type": "text", "text": API_ERROR_TEXT}],
        parent,
        error="unknown",
        isApiErrorMessage=True,
        **metadata,
    )
    item["message"]["model"] = "<synthetic>"
    return item


def imported_message(identifier="stored-error", **fields):
    """Model an already imported journal row without rewriting its stored fields."""
    return {
        "id": identifier,
        "native_message_id": ERROR_UUID,
        "role": "assistant",
        "kind": "text",
        "content": API_ERROR_TEXT,
        "timestamp": "2026-12-07T01:02:03.456Z",
        "ordinal": 42,
        "turn_id": None,
        **fields,
    }


def test_native_api_error_keeps_flags_original_text_identity_and_historical_time(history, tmp_path):
    """Confirmed metadata makes the real connection failure a historical error."""
    path = transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native_error()])
    database = legacy_db(tmp_path)
    original = path.read_bytes()
    database_original = database.read_bytes()

    imported = history.import_legacy_session(tmp_path, APP_ID)
    error = imported["messages"][1]

    assert error["kind"] == "error"
    assert error["error"] == "unknown"
    assert error["isApiErrorMessage"] is True
    assert error["is_api_error_message"] is True
    assert error["content"] == API_ERROR_TEXT
    assert error["raw_content"] == {"type": "text", "text": API_ERROR_TEXT}
    assert error["id"] == error["native_message_id"] == ERROR_UUID
    assert error["timestamp"] == "2026-12-07T01:02:03.456Z"
    assert error["error_detail"]["source"] == "provider"
    assert error["error_detail"]["historical"] is True
    assert error["error_detail"]["occurred_at"] == error["timestamp"]
    assert error["error_detail"]["technical_detail"] == API_ERROR_TEXT
    assert error["error_detail"]["sdk_error"] == "unknown"
    assert error["error_detail"]["retryable"] is True
    assert path.read_bytes() == original
    assert database.read_bytes() == database_original
    assert (
        history.read_native_session(tmp_path / ".cloudcli/.claude", NATIVE_ID)["messages"]
        == imported["messages"]
    )


@pytest.mark.parametrize("location", ["outer_flag", "outer_error", "nested_flag", "nested_error"])
def test_native_error_metadata_is_authoritative_at_its_actual_wrapper_location(
    history, tmp_path, location
):
    """Either explicit native API marker works without requiring a text prefix."""
    failed = row(ERROR_UUID, "assistant", "Provider diagnostic", USER_UUID)
    target = failed["message"] if location.startswith("nested") else failed
    target["isApiErrorMessage" if location.endswith("flag") else "error"] = (
        True if location.endswith("flag") else "authentication_failed"
    )
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])

    message = history.import_legacy_session(tmp_path, NATIVE_ID)["messages"][1]

    assert message["kind"] == "error"
    assert message["content"] == "Provider diagnostic"
    assert message["error_detail"]["historical"] is True


@pytest.mark.parametrize("role", ["user", "assistant"])
@pytest.mark.parametrize(
    "metadata",
    [{}, {"error": None}, {"error": "", "isApiErrorMessage": False}, {"isApiErrorMessage": "true"}],
)
def test_unconfirmed_error_like_text_and_synthetic_models_remain_ordinary(
    history, tmp_path, role, metadata
):
    """Literal examples, normal output and synthetic models do not prove a failure."""
    example = row(
        ERROR_UUID, role, f"Example:\n```text\n{API_ERROR_TEXT}\n```", USER_UUID, **metadata
    )
    example["message"]["model"] = "<synthetic>"
    transcript(tmp_path, [row(USER_UUID, "user", "Explain this example"), example])

    message = history.import_legacy_session(tmp_path, NATIVE_ID)["messages"][-1]

    assert message["kind"] == "text"
    assert message["role"] == role
    assert "error_detail" not in message
    assert API_ERROR_TEXT in message["content"]


def test_api_flags_on_user_tool_result_do_not_promote_a_local_tool_failure(history, tmp_path):
    """A failed tool stays inside its activity even if its text quotes an API error."""
    tool = row(
        OTHER_UUID,
        "user",
        [
            {
                "type": "tool_result",
                "tool_use_id": "read-1",
                "is_error": True,
                "content": API_ERROR_TEXT,
            }
        ],
        ERROR_UUID,
        error="unknown",
        isApiErrorMessage=True,
    )
    transcript(
        tmp_path,
        [
            row(USER_UUID, "user", "Read the file"),
            row(
                ERROR_UUID,
                "assistant",
                [{"type": "tool_use", "id": "read-1", "name": "Read", "input": {}}],
                USER_UUID,
            ),
            tool,
        ],
    )

    message = history.import_legacy_session(tmp_path, NATIVE_ID)["messages"][-1]

    assert message["kind"] == "tool_result"
    assert message["role"] == "tool"
    assert message["status"] == "error"
    assert message["content"] == API_ERROR_TEXT
    assert "error_detail" not in message


def test_confirmed_error_preserves_nontext_blocks_and_split_native_identity(history, tmp_path):
    """Only confirmed textual error blocks gain display provenance in a mixed message."""
    failed = native_error()
    failed["message"]["content"] = [
        {"type": "thinking", "thinking": "Keep the valid reasoning", "signature": "signed"},
        {"type": "tool_use", "id": "read-1", "name": "Read", "input": {"path": "source.md"}},
        {"type": "text", "text": API_ERROR_TEXT},
    ]
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])

    messages = history.import_legacy_session(tmp_path, NATIVE_ID)["messages"][1:]

    assert [message["id"] for message in messages] == [
        f"{ERROR_UUID}:{index}" for index in range(3)
    ]
    assert {message["native_message_id"] for message in messages} == {ERROR_UUID}
    assert [message["kind"] for message in messages] == ["thinking", "tool_use", "error"]
    assert all("error_detail" not in message for message in messages[:2])
    assert [message["raw_content"] for message in messages] == failed["message"]["content"]


def test_legacy_error_annotations_are_additive_exact_uuid_matches_and_leave_history_untouched(
    history, tmp_path
):
    """Enrichment returns metadata patches, never a replacement imported branch."""
    path = transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native_error()])
    stored = [
        imported_message(
            "plain", native_message_id=USER_UUID, role="user", content="Continue", ordinal=41
        ),
        imported_message(),
        imported_message("live-turn", turn_id="accepted-turn"),
        imported_message("quoted-same-text", native_message_id=OTHER_UUID),
        imported_message("same-id-no-native", native_message_id=None),
        imported_message("reasoning", kind="thinking"),
        imported_message("tool", role="tool", kind="tool_result"),
    ]
    original_rows = deepcopy(stored)
    original_native = path.read_bytes()

    annotations = history.legacy_error_annotations(tmp_path, NATIVE_ID, stored)

    assert annotations is not None and len(annotations) == 1
    annotation = annotations[0]
    assert annotation["id"] == "stored-error"
    assert annotation["native_message_id"] == ERROR_UUID
    assert annotation["kind"] == "error"
    assert annotation["error_detail"]["historical"] is True
    assert annotation["error_detail"]["occurred_at"] == original_rows[1]["timestamp"]
    assert annotation["error_detail"]["technical_detail"] == API_ERROR_TEXT
    assert not {"content", "raw_content", "timestamp", "ordinal", "turn_id"} & annotation.keys()
    assert history.legacy_error_annotations(tmp_path, NATIVE_ID, stored) == annotations
    assert stored == original_rows
    assert path.read_bytes() == original_native
    assert not (path.parent.parent.parent / "history-archive").exists()


def test_legacy_error_annotations_use_canonical_config_root_and_keep_native_time(history, tmp_path):
    """A stable app/native DB mapping does not make the workspace a Claude config root."""
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native_error()])
    legacy_db(tmp_path)
    stored = [imported_message(timestamp="2026-12-08T09:00:00Z")]

    annotations = history.legacy_error_annotations(tmp_path, NATIVE_ID, stored)

    assert (
        annotations and annotations[0]["error_detail"]["occurred_at"] == "2026-12-07T01:02:03.456Z"
    )
    assert stored[0]["timestamp"] == "2026-12-08T09:00:00Z"


@pytest.mark.parametrize(
    "evidence",
    [
        "missing",
        "malformed",
        "bad_parent",
        "duplicate_uuid",
        "cross_session",
        "ambiguous",
        "symlink",
        "unreadable",
    ],
)
def test_legacy_error_annotations_refuse_incomplete_or_ambiguous_native_evidence(
    history, tmp_path, monkeypatch, evidence
):
    """Unavailable or uncertain native evidence never authorizes changing old rows."""
    path = transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native_error()])
    if evidence == "missing":
        path.unlink()
    elif evidence == "malformed":
        with path.open("a") as stream:
            stream.write('{"unfinished":')
    elif evidence == "bad_parent":
        transcript(tmp_path, [native_error(parent=OTHER_UUID)])
    elif evidence == "duplicate_uuid":
        transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native_error(), native_error()])
    elif evidence == "cross_session":
        transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native_error(sessionId=APP_ID)])
    elif evidence == "ambiguous":
        other = path.parent.parent / "-another-project" / path.name
        other.parent.mkdir()
        other.write_bytes(path.read_bytes())
    elif evidence == "symlink":
        outside = tmp_path / "outside.jsonl"
        path.rename(outside)
        path.symlink_to(outside)
    else:

        def unreadable(*_args):
            raise OSError("private native diagnostic must not escape")

        monkeypatch.setattr(history, "_read_owned", unreadable)
    stored = [imported_message()]
    original = deepcopy(stored)

    assert history.legacy_error_annotations(tmp_path, NATIVE_ID, stored) is None
    assert stored == original


def test_legacy_error_annotations_never_infer_an_unknown_session_or_resurrect_an_old_branch(
    history, tmp_path
):
    """Current native branch selection and exact provider IDs bound every annotation."""
    transcript(
        tmp_path,
        [
            row(USER_UUID, "user", "Old root"),
            native_error(OLD_ERROR_UUID),
            row(OTHER_UUID, "user", "Replacement root"),
            native_error(ERROR_UUID, parent=OTHER_UUID),
            row("late-old", "assistant", "Late obsolete output", OLD_ERROR_UUID),
        ],
    )
    stored = [
        imported_message("old", native_message_id=OLD_ERROR_UUID),
        imported_message("current"),
    ]
    original = deepcopy(stored)

    assert history.legacy_error_annotations(tmp_path, None, stored) is None
    assert history.legacy_error_annotations(tmp_path, "../outside", stored) is None
    assert history.legacy_error_annotations(tmp_path, APP_ID, stored) is None
    annotations = history.legacy_error_annotations(tmp_path, NATIVE_ID, stored)

    assert annotations and [message["id"] for message in annotations] == ["current"]
    assert stored == original


def test_legacy_error_annotations_return_empty_only_for_reliable_no_error_evidence(
    history, tmp_path
):
    """A clean scan of ordinary output and a genuinely empty file is a safe no-op."""
    transcript(
        tmp_path,
        [
            row(USER_UUID, "user", "Explain"),
            row(ERROR_UUID, "assistant", API_ERROR_TEXT, USER_UUID),
        ],
    )
    assert history.legacy_error_annotations(tmp_path, NATIVE_ID, [imported_message()]) == []
    transcript(tmp_path, [])
    assert history.legacy_error_annotations(tmp_path, NATIVE_ID, [imported_message()]) == []


def test_historical_diagnostic_redaction_leaves_native_and_stored_raw_text_intact(
    history, tmp_path
):
    """Only the public technical detail is redacted during additive enrichment."""
    failed = native_error()
    raw = f"{API_ERROR_TEXT}\nAuthorization: Bearer private-token\nhttps://host.invalid/api?api_key=private-key"
    failed["message"]["content"][0]["text"] = raw
    path = transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])
    stored = [imported_message(content=raw)]
    original = path.read_bytes()

    annotations = history.legacy_error_annotations(tmp_path, NATIVE_ID, stored)

    assert annotations
    diagnostic = annotations[0]["error_detail"]["technical_detail"]
    assert "private-token" not in diagnostic and "private-key" not in diagnostic
    assert "ECONNRESET" in diagnostic
    assert stored[0]["content"] == raw
    assert path.read_bytes() == original


def test_historical_error_without_native_timestamp_does_not_acquire_a_new_time(history, tmp_path):
    """Unknown historical time stays unknown rather than looking like a new failure."""
    failed = native_error()
    failed.pop("timestamp")
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])

    annotations = history.legacy_error_annotations(tmp_path, NATIVE_ID, [imported_message()])

    assert annotations and annotations[0]["error_detail"]["occurred_at"] is None


@pytest.mark.parametrize("location", ["outer", "nested"])
@pytest.mark.parametrize("field", ["http_status", "api_error_status"])
def test_confirmed_native_error_preserves_explicit_http_status_without_inventing_text(
    history, tmp_path, location, field
):
    """An original native status survives even when the error text contains no code."""
    failed = native_error()
    failed["message"]["content"] = "Provider temporarily unavailable"
    target = failed if location == "outer" else failed["message"]
    target[field] = 503
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])

    message = history.import_legacy_session(tmp_path, NATIVE_ID)["messages"][-1]

    assert message["error_detail"]["http_status"] == 503
    assert message["error_detail"]["code"] == "overloaded"
    assert message["content"] == "Provider temporarily unavailable"


@pytest.mark.parametrize("location", ["outer", "nested"])
@pytest.mark.parametrize("field", ["http_status", "api_error_status"])
@pytest.mark.parametrize("status,code", [(503, "overloaded"), (403, "permission_denied")])
def test_structured_historical_status_outranks_incidental_diagnostic_text(
    history, tmp_path, location, field, status, code
):
    """Verified native status wins without changing the original diagnostic evidence."""
    failed = native_error()
    original_text = "Earlier example: HTTP 401; incidental ECONNRESET from an earlier attempt."
    failed["message"]["content"][0]["text"] = original_text
    target = failed if location == "outer" else failed["message"]
    target[field] = status
    path = transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])
    original_native = path.read_bytes()
    stored = [imported_message(content=original_text)]
    original_stored = deepcopy(stored)

    message = history.read_native_session(tmp_path / ".cloudcli/.claude", NATIVE_ID)["messages"][-1]
    annotations = history.legacy_error_annotations(tmp_path, NATIVE_ID, stored)

    assert message[field] == status
    assert message["error_detail"]["http_status"] == status
    assert message["error_detail"]["code"] == code
    assert annotations and annotations[0][field] == status
    assert annotations[0]["error_detail"] == message["error_detail"]
    assert message["content"] == original_text
    assert message["raw_content"] == {"type": "text", "text": original_text}
    assert message["id"] == message["native_message_id"] == ERROR_UUID
    assert message["timestamp"] == failed["timestamp"]
    assert stored == original_stored and path.read_bytes() == original_native


@pytest.mark.parametrize("field", ["http_status", "api_error_status"])
@pytest.mark.parametrize("value", [None, True, False, 99, 600, 503.0, "503", {"status": 503}])
def test_invalid_historical_status_is_not_promoted_or_fabricated(history, tmp_path, field, value):
    """Invalid native status values cannot become verified HTTP metadata."""
    failed = native_error()
    failed[field] = value
    failed["message"][field] = value
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])

    message = history.import_legacy_session(tmp_path, NATIVE_ID)["messages"][-1]
    annotations = history.legacy_error_annotations(tmp_path, NATIVE_ID, [imported_message()])

    assert field not in message
    assert message["error_detail"]["http_status"] is None
    assert message["error_detail"]["code"] == "connection_reset"
    assert annotations and field not in annotations[0]
    assert annotations[0]["error_detail"]["http_status"] is None


def test_absent_native_http_status_remains_absent(history, tmp_path):
    """A native network failure is not assigned a guessed HTTP status."""
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native_error()])

    message = history.import_legacy_session(tmp_path, NATIVE_ID)["messages"][-1]

    assert "http_status" not in message and "api_error_status" not in message
    assert message["error_detail"]["http_status"] is None


@pytest.mark.parametrize("field", ["http_status", "api_error_status"])
@pytest.mark.parametrize("invalid", [None, True, 600, "403"])
def test_verified_nested_status_survives_an_invalid_outer_placeholder(
    history, tmp_path, field, invalid
):
    """An invalid outer placeholder cannot mask verified native message metadata."""
    failed = native_error()
    failed[field] = invalid
    failed["message"][field] = 403
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])

    message = history.import_legacy_session(tmp_path, NATIVE_ID)["messages"][-1]

    assert message[field] == 403
    assert message["error_detail"]["http_status"] == 403
    assert message["error_detail"]["code"] == "permission_denied"


def test_legacy_error_annotations_match_split_block_ids_or_refuse_ambiguity(history, tmp_path):
    """A shared UUID does not authorize guessing which split block supplies detail."""
    failed = native_error()
    failed["message"]["content"] = [
        {"type": "text", "text": API_ERROR_TEXT},
        {"type": "text", "text": "HTTP 503: service unavailable"},
    ]
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), failed])
    stored = [
        imported_message(f"{ERROR_UUID}:0"),
        imported_message(f"{ERROR_UUID}:1", content="HTTP 503: service unavailable"),
    ]

    annotations = history.legacy_error_annotations(tmp_path, NATIVE_ID, stored)

    assert annotations and [item["id"] for item in annotations] == [item["id"] for item in stored]
    assert [item["error_detail"]["technical_detail"] for item in annotations] == [
        item["content"] for item in stored
    ]
    assert history.legacy_error_annotations(tmp_path, NATIVE_ID, [imported_message()]) is None


def test_legacy_error_annotations_do_not_treat_arbitrary_native_labels_as_uuids(history, tmp_path):
    """Neither a display id nor exact matching prose substitutes for a native UUID."""
    transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native_error("display-label")])

    assert (
        history.legacy_error_annotations(
            tmp_path, NATIVE_ID, [imported_message(native_message_id="display-label")]
        )
        == []
    )


def test_confirmed_native_error_does_not_weaken_anchored_withdrawal(history, tmp_path):
    """A stored API response is still meaningful output and cannot be withdrawn."""
    path = transcript(tmp_path, [row(USER_UUID, "user", "Old prompt")])
    config = tmp_path / ".cloudcli/.claude"
    anchor = history.capture_native_turn_anchor(config, NATIVE_ID)
    with path.open("a") as stream:
        stream.write(json.dumps(row(OTHER_UUID, "user", "Cancel me", USER_UUID)) + "\n")
        stream.write(json.dumps(native_error(parent=OTHER_UUID)) + "\n")
    original = path.read_bytes()

    assert not history.withdraw_native_turn(config, NATIVE_ID, "Cancel me", anchor=anchor)
    assert path.read_bytes() == original
    assert not (config / "history-archive").exists()


def test_import_resolves_app_uuid_and_relocated_container_path(history, tmp_path, caplog):
    """Resolve app/native ids and drafts without reading unrelated auth data."""
    path = transcript(
        tmp_path, [row("u1", "user", "  original\n"), row("a1", "assistant", "answer", "u1")]
    )
    database = legacy_db(
        tmp_path, jsonl_path=f"/workspace/.cloudcli/.claude/projects/-workspace/{NATIVE_ID}.jsonl"
    )
    before = database.read_bytes()

    imported = history.import_legacy_session(tmp_path, APP_ID)

    assert imported["native_session_id"] == NATIVE_ID
    assert imported["legacy_draft"] == "  unfinished draft\n"
    assert contents(imported) == ["  original\n", "answer"]
    assert imported["messages"][0]["id"] == "u1"
    assert imported["messages"][0]["timestamp"] == "2026-12-07T01:02:03.456Z"
    assert "never-expose-this-secret" not in json.dumps(imported) + caplog.text
    assert database.read_bytes() == before
    assert path.is_file()


def test_import_selects_edited_branch_even_with_late_obsolete_rows(history, tmp_path):
    """Exclude superseded descendants even when an old worker appends later."""
    transcript(
        tmp_path,
        [
            row("u1", "user", "first"),
            row("a1", "assistant", "first answer", "u1"),
            row("u2", "user", "obsolete", "a1"),
            row("a2", "assistant", "obsolete answer", "u2"),
            row("u2-edit", "user", "replacement", "a1"),
            row("a2-edit", "assistant", "current answer", "u2-edit"),
            row("late-old", "assistant", "late obsolete", "a2"),
        ],
    )
    legacy_db(tmp_path)

    assert contents(history.import_legacy_session(tmp_path, APP_ID)) == [
        "first",
        "first answer",
        "replacement",
        "current answer",
    ]


def test_root_edit_and_explicit_leaf_keep_only_live_branch(history, tmp_path):
    """A replacement root and an explicit active leaf must not revive old turns."""
    transcript(
        tmp_path,
        [
            row("old-root", "user", "obsolete root"),
            row("old-answer", "assistant", "obsolete answer", "old-root"),
            row("new-root", "user", "new root"),
            row("a-new", "assistant", "active answer", "new-root"),
            row("alternate", "assistant", "abandoned retry", "new-root"),
            {"type": "summary", "leafUuid": "a-new", "summary": "internal summary"},
        ],
    )

    assert contents(history.import_legacy_session(tmp_path, NATIVE_ID)) == [
        "new root",
        "active answer",
    ]


def test_preserves_parallel_tools_raw_results_and_structured_blocks(history, tmp_path):
    """Keep every parallel tool result, raw input, and non-text content block."""
    image = {
        "type": "image",
        "source": {"type": "base64", "media_type": "image/png", "data": "sample"},
    }
    tool_input = {"command": "printf '  raw\\n'", "nested": {"keep": [1, None]}}
    output = [{"type": "text", "text": "  exact output\n"}, image]
    transcript(
        tmp_path,
        [
            row("u1", "user", "use both tools"),
            row(
                "a1",
                "assistant",
                [
                    {"type": "thinking", "thinking": "  raw reasoning\n", "signature": "keep"},
                    {"type": "tool_use", "id": "tool-1", "name": "Bash", "input": tool_input},
                    {
                        "type": "tool_use",
                        "id": "tool-2",
                        "name": "Read",
                        "input": {"file_path": "x"},
                    },
                ],
                "u1",
            ),
            row(
                "result-1",
                "user",
                [{"type": "tool_result", "tool_use_id": "tool-1", "content": output}],
                "a1",
            ),
            row(
                "result-2",
                "user",
                [
                    {
                        "type": "tool_result",
                        "tool_use_id": "tool-2",
                        "content": "failed",
                        "is_error": True,
                    }
                ],
                "a1",
            ),
            row("meta", "user", "synthetic note", "result-2", isMeta=True),
        ],
    )

    imported = history.import_legacy_session(tmp_path, NATIVE_ID)
    calls = [message for message in imported["messages"] if message.get("kind") == "tool_use"]
    results = [message for message in imported["messages"] if message.get("kind") == "tool_result"]
    assert len(calls) == len(results) == 2
    assert calls[0]["tool_use_id"] == "tool-1"
    assert calls[0]["input"] == tool_input
    assert calls[0]["tool_name"] == "Bash"
    assert results[0]["content"] == output
    assert results[1]["status"] == "error"
    assert all(message["role"] == "tool" for message in results)
    assert [
        message["content"] for message in imported["messages"] if message["role"] == "user"
    ] == ["use both tools"]
    assert len({message["id"] for message in imported["messages"]}) == len(imported["messages"])


def test_tool_only_history_has_no_meaningful_user(history, tmp_path):
    """Native tool-result rows must not masquerade as stored user prompts."""
    transcript(
        tmp_path,
        [
            row(
                "result",
                "user",
                [{"type": "tool_result", "tool_use_id": "tool", "content": "result"}],
            )
        ],
    )

    imported = history.import_legacy_session(tmp_path, NATIVE_ID)

    assert imported["messages"][0]["role"] == "tool"
    assert not any(message["role"] == "user" for message in imported["messages"])


@pytest.mark.parametrize("old_schema", [True, False])
def test_pre_mapping_schema_and_unmapped_new_session(history, tmp_path, old_schema):
    """Only a genuinely old schema treats the app id as a native resume id."""
    legacy_db(tmp_path, old_schema=old_schema, native_id=None)
    if old_schema:
        transcript(tmp_path, [row("u1", "user", "old schema")])

    imported = history.import_legacy_session(tmp_path, NATIVE_ID if old_schema else APP_ID)

    assert imported["native_session_id"] == (NATIVE_ID if old_schema else None)
    assert contents(imported) == (["old schema"] if old_schema else [])
    assert imported["legacy_draft"] == "  unfinished draft\n"


def test_absent_database_and_empty_workspace_are_side_effect_free(history, tmp_path):
    """An empty new workspace must neither create an auth DB nor invent a session."""
    assert history.import_legacy_session(tmp_path, APP_ID) == {
        "native_session_id": None,
        "messages": [],
        "legacy_draft": None,
    }
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("state", ["native_mapping", "empty_jsonl", "empty_database"])
def test_valid_empty_legacy_initialization_has_no_warnings(history, tmp_path, state):
    """Strict import callers can accept genuinely empty newly allocated state."""
    session_id = APP_ID
    if state == "native_mapping":
        legacy_db(tmp_path)
    elif state == "empty_jsonl":
        transcript(tmp_path, [])
        session_id = NATIVE_ID
    else:
        database = tmp_path / ".cloudcli/auth.db"
        database.parent.mkdir()
        database.touch()

    imported = history.import_legacy_session(tmp_path, session_id)

    assert imported["messages"] == []
    assert not imported.get("warnings")
    assert imported["native_session_id"] == (None if state == "empty_database" else NATIVE_ID)


def test_missing_indexed_transcript_is_reported_as_incomplete(history, tmp_path):
    """An explicitly indexed missing file must not look like a never-sent session."""
    legacy_db(
        tmp_path, jsonl_path=f"/workspace/.cloudcli/.claude/projects/-workspace/{NATIVE_ID}.jsonl"
    )

    imported = history.import_legacy_session(tmp_path, APP_ID)

    assert imported["messages"] == []
    assert "missing_legacy_transcript" in imported["warnings"]


def test_reads_committed_wal_session_mapping_without_checkpointing(history, tmp_path):
    """Readonly import includes committed mapping/draft changes still in the WAL."""
    database = legacy_db(tmp_path, native_id=None)
    transcript(tmp_path, [row("u1", "user", "committed WAL history")])
    with sqlite3.connect(database) as writer:
        writer.execute("PRAGMA journal_mode = WAL")
        writer.execute(
            "UPDATE sessions SET provider_session_id = ? WHERE session_id = ?", (NATIVE_ID, APP_ID)
        )
        writer.execute("UPDATE session_drafts SET draft_text = 'WAL draft'")
        writer.commit()
        before = database.read_bytes()

        imported = history.import_legacy_session(tmp_path, APP_ID)

        assert contents(imported) == ["committed WAL history"]
        assert imported["legacy_draft"] == "WAL draft"
        assert database.read_bytes() == before
        assert not imported.get("warnings")


def test_corrupt_database_is_reported_without_exposing_bytes(history, tmp_path, caplog):
    """Database failures expose only a safe warning code to the migration caller."""
    database = tmp_path / ".cloudcli/auth.db"
    database.parent.mkdir()
    database.write_bytes(b"malformed credential: do-not-expose-this-value")

    imported = history.import_legacy_session(tmp_path, APP_ID)

    assert "unreadable_legacy_database" in imported["warnings"]
    assert "do-not-expose-this-value" not in json.dumps(imported) + caplog.text


def test_unknown_provider_does_not_import_claude_or_credential_data(history, tmp_path):
    """Reject a non-Claude mapping even if a coincidentally named file exists."""
    legacy_db(tmp_path, provider="codex")
    transcript(tmp_path, [row("u1", "user", "wrong provider")])

    assert history.import_legacy_session(tmp_path, APP_ID)["messages"] == []


def test_malformed_rows_preserve_surrounding_history_and_report_incompleteness(
    history, tmp_path, caplog
):
    """A partial JSONL write must not erase valid earlier and later entries."""
    path = transcript(tmp_path, [row("u1", "user", "before")])
    with path.open("ab") as stream:
        stream.write(b'{"secret":"never-log-malformed-content"\n')
        stream.write(json.dumps(row("a1", "assistant", "after", "u1")).encode() + b"\n")

    imported = history.import_legacy_session(tmp_path, NATIVE_ID)

    assert contents(imported) == ["before", "after"]
    assert imported.get("warnings")
    assert "never-log-malformed-content" not in json.dumps(imported) + caplog.text


@pytest.mark.parametrize(
    "bad_fields",
    [
        {"uuid": []},
        {"parentUuid": {}},
        {"type": [], "message": {"role": [], "content": "broken"}},
        {"message": None},
    ],
)
def test_malformed_native_shapes_do_not_crash_or_silently_pass(history, tmp_path, bad_fields):
    """Malformed graph identifiers and roles produce explicit recoverability warnings."""
    transcript(
        tmp_path,
        [row("u1", "user", "valid"), row("bad", "assistant", "broken", "u1", **bad_fields)],
    )

    imported = history.import_legacy_session(tmp_path, NATIVE_ID)

    assert imported.get("warnings")


def test_unknown_content_blocks_and_direct_reader_remain_lossless(history, tmp_path):
    """Direct native reads retain image, unknown, and raw thinking block fields."""
    blocks = [
        {"type": "thinking", "thinking": "  keep reasoning\n", "signature": "signed-block"},
        {"type": "future_block", "data": {"keep": [1, 2, 3]}},
        {"type": "text", "text": "  final raw answer\n"},
    ]
    transcript(tmp_path, [row("u1", "user", "input"), row("a1", "assistant", blocks, "u1")])

    imported = history.read_native_session(tmp_path / ".cloudcli/.claude", NATIVE_ID)

    assert [message["raw_content"] for message in imported["messages"][1:]] == blocks
    assert {message["native_message_id"] for message in imported["messages"][1:]} == {"a1"}
    assert imported["messages"][-1]["content"] == "  final raw answer\n"
    assert not imported.get("warnings")


@pytest.mark.parametrize("escape", ["database", "config", "transcript", "db_path"])
def test_never_follows_workspace_symlinks_or_db_paths_outside_workspace(history, tmp_path, escape):
    """Refuse paths that could read another workspace's transcript or auth DB."""
    owned = tmp_path / "owned"
    outside = tmp_path / "outside"
    owned.mkdir()
    outside.mkdir()
    source = transcript(outside, [row("outside", "user", "private outside transcript")])
    outside_db = legacy_db(outside, jsonl_path=str(source))
    if escape == "database":
        (owned / ".cloudcli").mkdir()
        (owned / ".cloudcli/auth.db").symlink_to(outside_db)
    elif escape == "config":
        (owned / ".cloudcli").mkdir()
        (owned / ".cloudcli/.claude").symlink_to(
            outside / ".cloudcli/.claude", target_is_directory=True
        )
    elif escape == "transcript":
        path = transcript(owned, [])
        path.unlink()
        path.symlink_to(source)
    else:
        legacy_db(owned, jsonl_path=str(source))

    imported = history.import_legacy_session(
        owned, APP_ID if escape in {"database", "db_path"} else NATIVE_ID
    )

    assert imported["messages"] == []
    assert "private outside transcript" not in json.dumps(imported)


def test_withdraw_requires_anchor_and_never_deletes_older_identical_prompt(history, tmp_path):
    """Content equality alone never authorizes deleting an existing user turn."""
    path = transcript(tmp_path, [row("old", "user", "same prompt")])
    config = tmp_path / ".cloudcli/.claude"
    before = path.read_bytes()

    assert not history.withdraw_native_turn(config, NATIVE_ID, "same prompt")
    anchor = history.capture_native_turn_anchor(config, NATIVE_ID)
    history.withdraw_native_turn(config, NATIVE_ID, "same prompt", anchor=anchor)

    assert path.read_bytes() == before


def test_withdraw_only_new_unanswered_prompt_and_archive_original(history, tmp_path):
    """Remove exactly the anchored append, leaving the older duplicate intact."""
    path = transcript(
        tmp_path, [row("old", "user", "same prompt"), row("answer", "assistant", "done", "old")]
    )
    config = tmp_path / ".cloudcli/.claude"
    before = path.read_bytes()
    anchor = history.capture_native_turn_anchor(config, NATIVE_ID)
    with path.open("ab") as stream:
        stream.write(json.dumps(row("new", "user", "same prompt", "answer")).encode() + b"\n")
    appended = path.read_bytes()

    assert history.withdraw_native_turn(config, NATIVE_ID, "same prompt", anchor=anchor)

    assert path.read_bytes() == before
    archives = list((config / "history-archive").glob("*.jsonl"))
    assert len(archives) == 1 and archives[0].read_bytes() == appended
    assert archives[0].stat().st_mode & 0o777 == 0o600
    assert history.withdraw_native_turn(config, NATIVE_ID, "same prompt", anchor=anchor)
    assert path.read_bytes() == before


@pytest.mark.parametrize(
    "response", ["text", "tool_use", "tool_result", "thinking", "newer_user", "malformed"]
)
def test_withdraw_refuses_responses_or_changed_transcript(history, tmp_path, response):
    """Any meaningful response, extra prompt, or uncertain write blocks withdrawal."""
    path = transcript(
        tmp_path, [row("old", "user", "old"), row("answer", "assistant", "done", "old")]
    )
    config = tmp_path / ".cloudcli/.claude"
    anchor = history.capture_native_turn_anchor(config, NATIVE_ID)
    additions = [row("new", "user", "cancel me", "answer")]
    if response == "text":
        additions.append(row("response", "assistant", "partial answer", "new"))
    elif response == "tool_use":
        additions.append(
            row(
                "response",
                "assistant",
                [{"type": "tool_use", "id": "tool", "name": "Bash", "input": {}}],
                "new",
            )
        )
    elif response == "tool_result":
        additions.append(
            row(
                "response",
                "user",
                [{"type": "tool_result", "tool_use_id": "tool", "content": ""}],
                "new",
            )
        )
    elif response == "thinking":
        additions.append(
            row("response", "assistant", [{"type": "thinking", "thinking": "reasoning"}], "new")
        )
    elif response == "newer_user":
        additions.append(row("newer", "user", "another request", "new"))
    with path.open("ab") as stream:
        stream.write("".join(json.dumps(item) + "\n" for item in additions).encode())
        if response == "malformed":
            stream.write(b"{unfinished")
    before = path.read_bytes()

    assert not history.withdraw_native_turn(config, NATIVE_ID, "cancel me", anchor=anchor)
    assert path.read_bytes() == before


def test_anchor_supports_first_sdk_session_without_prior_native_id(history, tmp_path):
    """A new native id is safe only if its transcript did not predate the anchor."""
    config = tmp_path / ".cloudcli/.claude"
    anchor = history.capture_native_turn_anchor(config, None)
    path = transcript(tmp_path, [row("new", "user", "first request")])

    assert history.withdraw_native_turn(config, NATIVE_ID, "first request", anchor=anchor)
    assert path.read_bytes() == b""


@pytest.mark.parametrize("marker", ["sdk", "other_prompt", "literal", "other_entrypoint"])
def test_withdraw_recognizes_only_same_sdk_prompt_interrupt(history, tmp_path, marker):
    """The CLI interrupt sentinel is not a second author message in that turn."""
    path = transcript(tmp_path, [row("old", "user", "old request")])
    config = tmp_path / ".cloudcli/.claude"
    before = path.read_bytes()
    anchor = history.capture_native_turn_anchor(config, NATIVE_ID)
    prompt = row("new", "user", "cancel me", "old", promptId="request-1", entrypoint="sdk-py")
    sentinel = row(
        "interrupt",
        "user",
        [{"type": "text", "text": "[Request interrupted by user]"}],
        "new",
        promptId="request-1",
        entrypoint="sdk-py",
    )
    if marker == "other_prompt":
        sentinel["promptId"] = "request-2"
    elif marker == "literal":
        sentinel["message"]["content"] = "[Request interrupted by user]"
    elif marker == "other_entrypoint":
        sentinel["entrypoint"] = "cli"
    with path.open("ab") as stream:
        stream.write("".join(json.dumps(item) + "\n" for item in [prompt, sentinel]).encode())
    appended = path.read_bytes()

    assert history.withdraw_native_turn(config, NATIVE_ID, "cancel me", anchor=anchor) == (
        marker == "sdk"
    )
    assert path.read_bytes() == (before if marker == "sdk" else appended)
    if marker == "sdk":
        assert list((config / "history-archive").glob("*.jsonl"))[0].read_bytes() == appended


def test_renamed_preexisting_transcript_is_not_a_new_turn(history, tmp_path):
    """Moving an older identical pending prompt cannot bypass the pre-send anchor."""
    path = transcript(tmp_path, [row("old", "user", "same prompt")])
    config = tmp_path / ".cloudcli/.claude"
    anchor = history.capture_native_turn_anchor(config, None)
    destination = config / "projects/renamed-project" / path.name
    destination.parent.mkdir()
    path.rename(destination)
    before = destination.read_bytes()

    assert not history.withdraw_native_turn(config, NATIVE_ID, "same prompt", anchor=anchor)
    assert destination.read_bytes() == before


def test_changed_prefix_blocks_withdrawal(history, tmp_path):
    """Even a matching new prompt cannot authorize rewriting modified old history."""
    path = transcript(
        tmp_path, [row("old", "user", "original"), row("a1", "assistant", "answer", "old")]
    )
    config = tmp_path / ".cloudcli/.claude"
    anchor = history.capture_native_turn_anchor(config, NATIVE_ID)
    path.write_text(
        path.read_text().replace("original", "modified")
        + json.dumps(row("new", "user", "cancel", "a1"))
        + "\n",
        encoding="utf-8",
    )
    before = path.read_bytes()

    assert not history.withdraw_native_turn(config, NATIVE_ID, "cancel", anchor=anchor)
    assert path.read_bytes() == before


def test_atomic_replace_failure_keeps_original_and_archive(history, tmp_path, monkeypatch):
    """A failed publish leaves exact original history and its recovery archive intact."""
    path = transcript(tmp_path, [])
    config = tmp_path / ".cloudcli/.claude"
    anchor = history.capture_native_turn_anchor(config, NATIVE_ID)
    path.write_text(json.dumps(row("new", "user", "cancel")) + "\n", encoding="utf-8")
    original = path.read_bytes()

    def failed_replace(*args):
        raise OSError("publish failed")

    monkeypatch.setattr(history.os, "replace", failed_replace)

    assert not history.withdraw_native_turn(config, NATIVE_ID, "cancel", anchor=anchor)
    assert path.read_bytes() == original
    assert list((config / "history-archive").glob("*.jsonl"))[0].read_bytes() == original
    assert list(path.parent.glob("*.tmp")) == []


def test_withdraw_refuses_symlink_archive(history, tmp_path):
    """An anchored withdrawal never archives or writes through a symlink."""
    path = transcript(tmp_path, [row("u1", "user", "first")])
    config = tmp_path / ".cloudcli/.claude"
    anchor = history.capture_native_turn_anchor(config, NATIVE_ID)
    with path.open("ab") as stream:
        stream.write(json.dumps(row("u2", "user", "cancel", "u1")).encode() + b"\n")
    outside = tmp_path / "outside"
    outside.mkdir()
    (config / "history-archive").symlink_to(outside, target_is_directory=True)
    original = path.read_bytes()

    assert not history.withdraw_native_turn(config, NATIVE_ID, "cancel", anchor=anchor)
    assert path.read_bytes() == original
    assert list(outside.iterdir()) == []


@pytest.mark.parametrize("placement", ["row", "message", "block"])
@pytest.mark.parametrize("aliases", [False, True])
def test_legacy_attribution_preserves_native_identity_and_source_bytes(
    history, tmp_path, placement, aliases
):
    """Explicit native attribution is additive metadata, never a rewritten transcript."""
    part = {"type": "text", "text": "  Complete native text\n"}
    native = row(OTHER_UUID, "assistant", [part], USER_UUID)
    metadata = (
        {
            "parentToolUseId": "parent-call",
            "agentId": "raw-agent",
            "taskId": "native-task",
            "taskType": "local_agent",
        }
        if aliases
        else {
            "parent_tool_use_id": "parent-call",
            "agent_id": "raw-agent",
            "task_id": "native-task",
            "task_type": "local_agent",
        }
    )
    target = native if placement == "row" else native["message"] if placement == "message" else part
    target.update(metadata)
    original = deepcopy(native)
    normalized = history._normalize([native])
    assert native == original
    message = normalized[0]
    assert message["parent_tool_use_id"] == "parent-call"
    assert message["agent_id"] == "raw-agent"
    assert message["task_id"] == "native-task"
    assert message["task_type"] == "local_agent"
    assert message["id"] == message["native_message_id"] == OTHER_UUID
    assert message["timestamp"] == native["timestamp"]
    assert message["content"] == part["text"]
    assert message["raw_content"] == part
    if placement == "message":
        path = transcript(tmp_path, [row(USER_UUID, "user", "Continue"), native])
        before = path.read_bytes()
        result = history.read_native_session(tmp_path / ".cloudcli/.claude", NATIVE_ID)
        assert result["messages"][-1] == message
        assert path.read_bytes() == before


@pytest.mark.parametrize("parent", [None, "verified-parent"])
def test_legacy_explicit_root_or_child_is_distinct_from_previous_message_uuid(history, parent):
    """Native parentUuid describes the message chain, not tool or agent ownership."""
    native = row(OTHER_UUID, "assistant", "Original text", USER_UUID, parent_tool_use_id=parent)
    message = history._normalize([native])[0]
    assert "parent_tool_use_id" in message and message["parent_tool_use_id"] == parent
    unknown = history._normalize([row(OTHER_UUID, "assistant", "Original text", USER_UUID)])[0]
    assert "parent_tool_use_id" not in unknown and "agent_id" not in unknown


def test_legacy_invalid_or_conflicting_attribution_stays_unknown(history):
    """Malformed metadata and conflicting native parents cannot manufacture a hierarchy."""
    native = row(
        OTHER_UUID,
        "assistant",
        "Text",
        USER_UUID,
        parent_tool_use_id=False,
        agent_id=[],
        task_type=12,
        task_id="",
    )
    message = history._normalize([native])[0]
    assert not {"parent_tool_use_id", "agent_id", "task_type", "task_id"} & message.keys()
    native["parent_tool_use_id"] = "one-parent"
    native["message"]["parentToolUseId"] = "different-parent"
    assert "parent_tool_use_id" not in history._normalize([native])[0]
    native["parent_tool_use_id"] = False
    assert history._normalize([native])[0]["parent_tool_use_id"] == "different-parent"


def test_legacy_tool_pair_keeps_own_call_id_and_raw_agent_identity_separate(history):
    """Spawning task metadata cannot replace a native call/result correlation ID."""
    native = row(
        OTHER_UUID,
        "assistant",
        [
            {
                "type": "tool_use",
                "id": "own-call",
                "name": "Read",
                "input": {"file_path": "paper.md"},
            },
            {
                "type": "tool_result",
                "tool_use_id": "own-call",
                "content": "Full result",
                "is_error": True,
            },
        ],
        USER_UUID,
        agent_id="raw-hook-agent",
        tool_use_id="spawning-call",
        task_type="local_bash",
    )
    before = deepcopy(native)
    messages = history._normalize([native])
    assert native == before
    assert [message["id"] for message in messages] == [f"{OTHER_UUID}:0", f"{OTHER_UUID}:1"]
    assert all(message["tool_use_id"] == "own-call" for message in messages)
    assert all(message["agent_id"] == "raw-hook-agent" for message in messages)
    assert all(message["task_type"] == "local_bash" for message in messages)
    assert all("parent_tool_use_id" not in message for message in messages)
    assert messages[1]["status"] == "error" and "error_detail" not in messages[1]
