"""Read legacy workspace conversations without importing or starting CloudCLI.

Only session mappings and composer drafts are read from the old auth database.
Transcript content is never logged, shortened, interpreted as configuration, or
read through a symlink. Mutation helpers require the caller to stop the SDK and
serialize access to the session first.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
from collections import defaultdict, deque
from contextlib import suppress
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

from agent_bridge_errors import make_error_detail, redact_error_text


def _warn(warnings: list[str], code: str) -> None:
    if code not in warnings:
        warnings.append(code)


def _identifier(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,199}", value))


def _owned_path(root: Path, path: Path) -> Path | None:
    """Reject traversal and every symlink, including a symlinked ownership root."""
    root = root.absolute()
    path = path.absolute()
    if ".." in path.parts or not path.is_relative_to(root):
        return None
    try:
        for component in (*reversed(path.parents), path):
            if component.is_symlink():
                return None
        return path
    except OSError:
        return None


def _read_owned(root: Path, path: Path) -> bytes:
    """Read a regular owned file without following a final-component symlink."""
    if _owned_path(root, path) is None:
        raise OSError("Unsafe history path")
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(descriptor, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise OSError("History is not a regular file")
        return stream.read()


def _result(
    native_id: str | None, messages: list[dict[str, Any]], draft: str | None, warnings: list[str]
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "native_session_id": native_id,
        "messages": messages,
        "legacy_draft": draft,
    }
    if warnings:
        result["warnings"] = warnings
    return result


def _legacy_metadata(
    root: Path, session_id: str, warnings: list[str]
) -> tuple[dict[str, Any] | None, str | None]:
    database = root / ".cloudcli/auth.db"
    if not database.exists() and not database.is_symlink():
        return None, None
    for suffix in ("", "-wal", "-shm", "-journal"):
        if _owned_path(root, Path(str(database) + suffix)) is None:
            _warn(warnings, "unsafe_legacy_database")
            return None, None
    record = None
    draft = None
    try:
        connection = sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True, timeout=1)
        try:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA query_only = ON")
            connection.execute("PRAGMA trusted_schema = OFF")
            connection.execute("BEGIN")
            columns = {column[1] for column in connection.execute("PRAGMA table_info(sessions)")}
            fields = [
                name
                for name in (
                    "session_id",
                    "provider",
                    "provider_session_id",
                    "project_path",
                    "jsonl_path",
                )
                if name in columns
            ]
            if "session_id" in columns:
                record = connection.execute(
                    f"SELECT {', '.join(fields)} FROM sessions WHERE session_id = ?", (session_id,)
                ).fetchone()
                if record is None and {"provider_session_id", "provider"}.issubset(columns):
                    matches = connection.execute(
                        f"SELECT {', '.join(fields)} FROM sessions WHERE provider_session_id = ? AND provider = 'claude'",
                        (session_id,),
                    ).fetchall()
                    if len(matches) == 1:
                        record = matches[0]
                    elif matches:
                        _warn(warnings, "ambiguous_legacy_session")
            elif connection.execute(
                "SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1"
            ).fetchone():
                _warn(warnings, "missing_legacy_sessions_table")
            record = dict(record) if record is not None else None
            draft_columns = {
                column[1] for column in connection.execute("PRAGMA table_info(session_drafts)")
            }
            if {"draft_scope", "draft_text"}.issubset(draft_columns):
                scope = record["session_id"] if record else session_id
                order = " ORDER BY updated_at DESC" if "updated_at" in draft_columns else ""
                saved = connection.execute(
                    f"SELECT draft_text FROM session_drafts WHERE draft_scope = ?{order} LIMIT 1",
                    (scope,),
                ).fetchone()
                if saved is not None and isinstance(saved[0], str):
                    draft = saved[0]
        finally:
            connection.close()
    except (OSError, sqlite3.Error, ValueError):
        _warn(warnings, "unreadable_legacy_database")
    return record, draft


def _native_paths(config_dir: Path, native_id: str | None, warnings: list[str]) -> list[Path]:
    """Find only top-level native transcripts, never subagent files or configs."""
    projects = config_dir / "projects"
    if _owned_path(config_dir, projects) is None:
        _warn(warnings, "unsafe_native_config")
        return []
    if not projects.exists():
        return []
    paths = []
    try:
        for project in sorted(projects.iterdir()):
            if _owned_path(config_dir, project) is None:
                _warn(warnings, "unsafe_native_project")
                continue
            if not project.is_dir():
                continue
            candidates = (
                [project / f"{native_id}.jsonl"] if native_id else sorted(project.glob("*.jsonl"))
            )
            for candidate in candidates:
                if _owned_path(config_dir, candidate) is None:
                    _warn(warnings, "unsafe_native_transcript")
                    continue
                if candidate.is_file():
                    paths.append(candidate)
    except OSError:
        _warn(warnings, "unreadable_native_projects")
    return paths


def _find_native(
    config_dir: Path, native_id: str, warnings: list[str], project_path: str | None = None
) -> Path | None:
    paths = _native_paths(config_dir, native_id, warnings)
    if isinstance(project_path, str):
        encoded = re.sub(r"[^a-zA-Z0-9-]", "-", project_path)
        preferred = config_dir / "projects" / encoded / f"{native_id}.jsonl"
        if preferred in paths:
            return preferred
    if len(paths) == 1:
        return paths[0]
    if paths:
        _warn(warnings, "ambiguous_native_transcript")
    return None


def _main_row(row: dict[str, Any]) -> bool:
    return not (
        row.get("isSidechain") is True
        or row.get("agentId")
        or row.get("parent_tool_use_id")
        or row.get("parentToolUseId")
    )


def _content(row: dict[str, Any]) -> Any:
    message = row.get("message")
    return message.get("content") if isinstance(message, dict) else None


def _role(row: dict[str, Any]) -> str | None:
    message = row.get("message")
    role = message.get("role") if isinstance(message, dict) else None
    if isinstance(role, str):
        return role
    kind = row.get("type")
    return kind if isinstance(kind, str) else None


def _prompt(row: dict[str, Any]) -> bool:
    if _role(row) != "user" or row.get("isMeta") or row.get("isCompactSummary"):
        return False
    content = _content(row)
    if isinstance(content, str):
        return bool(content.strip())
    return isinstance(content, list) and any(
        isinstance(part, dict)
        and (
            part.get("type") in ("image", "document")
            or (
                part.get("type") == "text"
                and isinstance(part.get("text"), str)
                and part["text"].strip()
            )
        )
        for part in content
    )


def _tool_ids(row: dict[str, Any], kind: str) -> set[str]:
    content = _content(row)
    field = "id" if kind == "tool_use" else "tool_use_id"
    if not isinstance(content, list):
        return set()
    return {
        part[field]
        for part in content
        if isinstance(part, dict) and part.get("type") == kind and isinstance(part.get(field), str)
    }


def _parse(data: bytes, native_id: str, warnings: list[str]) -> list[dict[str, Any]]:
    rows = []
    offset = 0
    for index, raw in enumerate(data.splitlines(keepends=True)):
        start, offset = offset, offset + len(raw)
        if not raw.strip():
            continue
        try:
            row = json.loads(raw)
            if not isinstance(row, dict):
                raise ValueError("Not an object")
        except (ValueError, UnicodeError):
            _warn(warnings, "malformed_native_jsonl")
            continue
        if "message" in row and not isinstance(row["message"], dict):
            _warn(warnings, "malformed_native_message")
        if isinstance(row.get("message"), dict) and _role(row) is None:
            _warn(warnings, "malformed_native_message")
        if (
            "parentUuid" in row
            and row["parentUuid"] is not None
            and not isinstance(row["parentUuid"], str)
        ):
            _warn(warnings, "invalid_native_parent")
        if row.get("sessionId") not in (None, native_id):
            if _role(row) in {"user", "assistant"} and _main_row(row):
                _warn(warnings, "mismatched_native_session")
            continue
        row["_bridge_index"] = index
        row["_bridge_offset"] = start
        rows.append(row)
    return rows


def _active_rows(rows: list[dict[str, Any]], warnings: list[str]) -> list[dict[str, Any]]:
    """Select the active parent chain while retaining its parallel tool output."""
    rows = [row for row in rows if _main_row(row)]
    by_id = {}
    children: dict[str | None, list[str]] = defaultdict(list)
    siblings: dict[str | None, list[str]] = defaultdict(list)
    for row in rows:
        identifier = row.get("uuid")
        if not isinstance(identifier, str) or not identifier:
            if _role(row) in {"user", "assistant"}:
                _warn(warnings, "missing_native_message_id")
            continue
        if identifier in by_id:
            _warn(warnings, "duplicate_native_message_id")
        by_id[identifier] = row
        parent = row.get("parentUuid")
        if isinstance(parent, str) or parent is None:
            children[parent].append(identifier)
            if "parentUuid" in row and _prompt(row):
                siblings[parent].append(identifier)
    abandoned = set()
    pending = deque(identifier for group in siblings.values() for identifier in group[:-1])
    while pending:
        identifier = pending.popleft()
        if identifier not in abandoned:
            abandoned.add(identifier)
            pending.extend(children[identifier])
    surviving = [
        row for row in rows if not isinstance(row.get("uuid"), str) or row["uuid"] not in abandoned
    ]
    conversational = [row for row in surviving if isinstance(row.get("message"), dict)]
    if not conversational:
        return []
    latest = conversational[-1]
    leaf = latest.get("uuid")
    for row in surviving:
        hint = row.get("leafUuid")
        if isinstance(hint, str) and row["_bridge_index"] > latest["_bridge_index"]:
            if hint in by_id and hint not in abandoned:
                leaf = hint
            else:
                _warn(warnings, "invalid_native_leaf")
    if not any("parentUuid" in row for row in conversational):
        _warn(warnings, "unlinked_native_history")
        return conversational
    active: set[str] = set()
    current = leaf
    while isinstance(current, str) and current:
        if current in active:
            _warn(warnings, "cyclic_native_history")
            break
        row = by_id.get(current)
        if row is None or current in abandoned:
            _warn(warnings, "broken_native_parent_chain")
            break
        active.add(current)
        current = row.get("parentUuid")

    active_prompts = {identifier for identifier in active if _prompt(by_id[identifier])}
    active_tools = set().union(*(_tool_ids(by_id[identifier], "tool_use") for identifier in active))
    active_message_ids = {
        row["message"]["id"]
        for identifier in active
        if isinstance((row := by_id[identifier]).get("message"), dict)
        and isinstance(row["message"].get("id"), str)
    }
    for row in conversational:
        identifier = row.get("uuid")
        if not isinstance(identifier, str) or identifier in active:
            continue
        tools = _tool_ids(row, "tool_use") | _tool_ids(row, "tool_result")
        message_id = row["message"].get("id")
        same_message = isinstance(message_id, str) and message_id in active_message_ids
        if not tools and not same_message:
            continue
        current = row.get("parentUuid")
        visited = set()
        while isinstance(current, str) and current in by_id and current not in visited:
            visited.add(current)
            if _prompt(by_id[current]):
                break
            current = by_id[current].get("parentUuid")
        if (
            (isinstance(current, str) and current in active_prompts)
            or tools & active_tools
            or same_message
        ):
            active.add(identifier)
    return [
        row
        for row in conversational
        if not isinstance(row.get("uuid"), str) or row["uuid"] in active
    ]


def _native_error_metadata(row: dict[str, Any]) -> dict[str, Any]:
    """Retain explicit API-error provenance without inspecting conversation text."""
    body = row.get("message")
    body = body if isinstance(body, dict) else {}
    metadata: dict[str, Any] = {}
    for field in (
        "error",
        "isApiErrorMessage",
        "is_api_error_message",
        "http_status",
        "api_error_status",
    ):
        if field in {"http_status", "api_error_status"}:
            for source in (row, body):
                value = source.get(field)
                if isinstance(value, int) and not isinstance(value, bool) and 100 <= value <= 599:
                    metadata[field] = value
                    break
            continue
        source = row if field in row else body
        if field not in source:
            continue
        value = source[field]
        if field == "error":
            if isinstance(value, str):
                metadata[field] = redact_error_text(value)
            elif value is None:
                metadata[field] = None
        else:
            metadata[field] = value
    if "isApiErrorMessage" in metadata:
        metadata.setdefault("is_api_error_message", metadata["isApiErrorMessage"])
    elif "is_api_error_message" in metadata:
        metadata["isApiErrorMessage"] = metadata["is_api_error_message"]
    return metadata


def _native_attribution(*sources: Any) -> dict[str, Any]:
    """Preserve explicit native ownership, leaving absent or conflicting evidence unknown."""
    metadata = {}
    aliases = {
        "parent_tool_use_id": ("parent_tool_use_id", "parentToolUseId", "parentToolUseID"),
        "agent_id": ("agent_id", "agentId"),
        "task_id": ("task_id", "taskId"),
        "task_type": ("task_type", "taskType"),
        "tool_use_id": ("tool_use_id", "toolUseId", "toolUseID"),
    }
    for field_name, names in aliases.items():
        values = []
        for source in sources:
            if not isinstance(source, dict):
                continue
            for name in names:
                if name not in source:
                    continue
                value = source[name]
                if (
                    isinstance(value, str)
                    and value
                    or field_name == "parent_tool_use_id"
                    and value is None
                ) and value not in values:
                    values.append(value)
        if len(values) == 1:
            metadata[field_name] = values[0]
    return metadata


def _normalize(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    messages = []
    for row in rows:
        role = _role(row)
        if role not in {"user", "assistant", "system", "tool"}:
            continue
        if row.get("isMeta") or row.get("isCompactSummary"):
            role = "system"
        native_id = row.get("uuid")
        identifier = (
            native_id
            if isinstance(native_id, str) and native_id
            else f"legacy-line-{row['_bridge_index'] + 1}"
        )
        content = _content(row)
        parts = content if isinstance(content, list) else [content]
        error_metadata = _native_error_metadata(row)
        sdk_error = error_metadata.get("error")
        confirmed_error = role == "assistant" and (
            error_metadata.get("isApiErrorMessage") is True
            or error_metadata.get("is_api_error_message") is True
            or isinstance(sdk_error, str)
            and bool(sdk_error.strip())
        )
        for index, part in enumerate(parts):
            message: dict[str, Any] = {
                "id": identifier if len(parts) == 1 else f"{identifier}:{index}",
                "role": role,
                "content": part,
                "kind": "text" if isinstance(part, str) else "raw",
                **error_metadata,
                **_native_attribution(row, row.get("message"), part),
            }
            if isinstance(native_id, str) and native_id:
                message["native_message_id"] = native_id
            if "timestamp" in row:
                message["timestamp"] = row["timestamp"]
            if isinstance(part, dict):
                kind = part.get("type", "raw")
                message["kind"] = kind if isinstance(kind, str) else "raw"
                message["raw_content"] = part
                if kind == "text" and isinstance(part.get("text"), str):
                    message["content"] = part["text"]
                elif kind == "thinking" and isinstance(part.get("thinking"), str):
                    message["content"] = part["thinking"]
                elif kind == "tool_use":
                    message.update(
                        content="",
                        tool_name=part.get("name"),
                        tool_use_id=part.get("id"),
                        input=part.get("input"),
                    )
                elif kind == "tool_result":
                    message.update(
                        role="tool",
                        content=part.get("content"),
                        tool_use_id=part.get("tool_use_id"),
                        status="error" if part.get("is_error") else "completed",
                    )
            if confirmed_error and message["role"] == "assistant" and message["kind"] == "text":
                message["kind"] = "error"
                message["error_detail"] = make_error_detail(
                    message["content"],
                    sdk_error=sdk_error,
                    http_status=error_metadata.get(
                        "http_status", error_metadata.get("api_error_status")
                    ),
                    source="provider",
                    occurred_at=row.get("timestamp"),
                    historical=True,
                )
            messages.append(message)
    return messages


def _read_messages(
    root: Path, path: Path, native_id: str, warnings: list[str]
) -> list[dict[str, Any]]:
    try:
        return _normalize(
            _active_rows(_parse(_read_owned(root, path), native_id, warnings), warnings)
        )
    except OSError:
        _warn(warnings, "unreadable_native_transcript")
        return []


def import_legacy_session(workspace_root: Path, session_id: str) -> dict[str, Any]:
    """Recover one workspace's mapped Claude session and unsent legacy draft.

    Args:
        workspace_root: Owned directory mounted as ``/workspace`` in the runtime.
        session_id: Stable CloudCLI app id, or a pre-mapping native session id.

    Returns:
        Native session id, ordered full-content messages, and legacy draft. An
        optional ``warnings`` list contains safe codes for incomplete recovery;
        callers must not treat warned results as a fully successful migration.
        Tool results have role ``tool``; injected notes have role ``system``.
        Split blocks keep the source UUID in ``native_message_id``.
    """
    root = Path(workspace_root).absolute()
    warnings: list[str] = []
    if _owned_path(root, root) is None:
        return _result(None, [], None, ["unsafe_workspace_root"])
    record, draft = _legacy_metadata(root, session_id, warnings)
    if record and record.get("provider", "claude") != "claude":
        _warn(warnings, "unsupported_legacy_provider")
        return _result(None, [], draft, warnings)
    native_id = record.get("provider_session_id", record["session_id"]) if record else session_id
    raw_path = record.get("jsonl_path") if record else None
    if native_id is None and isinstance(raw_path, str) and raw_path.endswith(".jsonl"):
        native_id = Path(raw_path).stem
    if not _identifier(native_id):
        if native_id is not None:
            _warn(warnings, "invalid_native_session_id")
        return _result(None, [], draft, warnings)
    path = None
    if isinstance(raw_path, str) and raw_path:
        supplied = Path(raw_path)
        if supplied.is_absolute() and supplied.is_relative_to(Path("/workspace")):
            supplied = root / supplied.relative_to("/workspace")
        elif not supplied.is_absolute():
            supplied = root / supplied
        if _owned_path(root, supplied) is None or supplied.name != f"{native_id}.jsonl":
            _warn(warnings, "unsafe_legacy_transcript_path")
        elif supplied.is_file():
            path = supplied
    if path is None:
        path = _find_native(
            root / ".cloudcli/.claude",
            native_id,
            warnings,
            record.get("project_path") if record else None,
        )
    if path is None:
        if isinstance(raw_path, str) and raw_path:
            _warn(warnings, "missing_legacy_transcript")
        return _result(native_id if record else None, [], draft, warnings)
    return _result(native_id, _read_messages(root, path, native_id, warnings), draft, warnings)


def read_native_session(config_dir: Path, native_session_id: str) -> dict[str, Any]:
    """Read a full native session using the same lossless migration message shape.

    Args:
        config_dir: Owned Claude config directory, not a home directory.
        native_session_id: Provider-native transcript id.

    Returns:
        The import result shape with no legacy draft and optional safe warnings.
    """
    config_dir = Path(config_dir).absolute()
    warnings: list[str] = []
    if not _identifier(native_session_id):
        return _result(None, [], None, ["invalid_native_session_id"])
    path = _find_native(config_dir, native_session_id, warnings)
    if path is None:
        return _result(None, [], None, warnings)
    return _result(
        native_session_id,
        _read_messages(config_dir, path, native_session_id, warnings),
        None,
        warnings,
    )


def _native_uuid(value: Any) -> bool:
    """Require an actual provider UUID, never a display id or matching prose."""
    if not isinstance(value, str):
        return False
    try:
        return str(UUID(value)) == value.lower()
    except ValueError:
        return False


def legacy_error_annotations(
    workspace_root: Path, native_session_id: str | None, messages: list[dict[str, Any]]
) -> list[dict[str, Any]] | None:
    """Return additive error metadata for verified already imported native rows.

    Args:
        workspace_root: Owned workspace containing ``.cloudcli/.claude``.
        native_session_id: Provider-native transcript id, not the legacy app id.
        messages: Current stored rows; only imported assistant text is eligible.

    Returns:
        Compact annotations keyed by unchanged stored id and verified native UUID.
        Each carries ``kind`` and ``error_detail``, plus available native flags.
        An empty list means reliable evidence contained no eligible error. ``None``
        means evidence was unavailable or ambiguous and authorizes no update.
        Native files and supplied rows are never changed; the caller owns bounded
        enrichment scheduling and an additive, session-scoped journal transaction.
    """
    if native_session_id is None or not _identifier(native_session_id):
        return None
    recovered = read_native_session(Path(workspace_root) / ".cloudcli/.claude", native_session_id)
    if recovered.get("warnings") or recovered["native_session_id"] != native_session_id:
        return None
    errors: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for message in recovered["messages"]:
        native_uuid = message.get("native_message_id")
        if message.get("kind") == "error" and _native_uuid(native_uuid):
            errors[native_uuid].append(message)
    annotations = []
    for message in messages:
        if (
            message.get("role") != "assistant"
            or message.get("turn_id") is not None
            or message.get("kind", "text") not in {"text", "raw", "error"}
            or not isinstance(message.get("content"), str)
            or not isinstance(message.get("id"), str)
            or not _native_uuid(message.get("native_message_id"))
        ):
            continue
        candidates = errors.get(message["native_message_id"], [])
        if not candidates:
            continue
        exact = [candidate for candidate in candidates if candidate["id"] == message["id"]]
        if len(candidates) > 1 and len(exact) != 1:
            return None
        native = exact[0] if exact else candidates[0]
        annotations.append(
            {
                "id": message["id"],
                "native_message_id": message["native_message_id"],
                "kind": "error",
                "error_detail": native["error_detail"],
                **_native_error_metadata(native),
            }
        )
    return annotations


def capture_native_turn_anchor(config_dir: Path, native_session_id: str | None) -> dict[str, Any]:
    """Capture transcript boundaries before starting the SDK for a new turn.

    Args:
        config_dir: Owned Claude config directory used by the SDK.
        native_session_id: Existing native id, or ``None`` before the first run.

    Returns:
        An opaque checkpoint containing only ids, lengths, and content hashes.
        Pass it unchanged to ``withdraw_native_turn`` after closing the SDK.
        An invalid checkpoint cannot authorize a transcript modification.
    """
    config_dir = Path(config_dir).absolute()
    warnings: list[str] = []
    files = {}
    if native_session_id is not None and not _identifier(native_session_id):
        _warn(warnings, "invalid_native_session_id")
    else:
        for path in _native_paths(config_dir, native_session_id, warnings):
            try:
                data = _read_owned(config_dir, path)
                _parse(data, path.stem, warnings)
                if data and not data.endswith(b"\n"):
                    _warn(warnings, "incomplete_native_boundary")
                files[str(path.relative_to(config_dir))] = {
                    "size": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                }
            except OSError:
                _warn(warnings, "unreadable_native_transcript")
    if native_session_id is not None and len(files) > 1:
        _warn(warnings, "ambiguous_native_transcript")
    return {
        "version": 1,
        "config_dir": str(config_dir),
        "native_session_id": native_session_id,
        "files": files,
        "valid": not warnings,
    }


def _archive_and_replace(config_dir: Path, path: Path, original: bytes, replacement: bytes) -> bool:
    """Archive exact original bytes before publishing a private atomic rewrite."""
    archive_dir = config_dir / "history-archive"
    temporary = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        if _owned_path(config_dir, archive_dir) is None or _owned_path(config_dir, path) is None:
            return False
        if _read_owned(config_dir, path) != original:
            return False
        archive_dir.mkdir(mode=0o700, exist_ok=True)
        archive = archive_dir / f"{path.stem}-{uuid4().hex}.jsonl"
        for destination, content in ((archive, original), (temporary, replacement)):
            if _owned_path(config_dir, destination) is None:
                return False
            descriptor = os.open(
                destination,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                0o600,
            )
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
        for directory in (archive_dir, config_dir):
            descriptor = os.open(
                directory,
                os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0),
            )
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        if _owned_path(config_dir, path) is None or _read_owned(config_dir, path) != original:
            return False
        os.replace(temporary, path)
        descriptor = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        return True
    except OSError:
        return False
    finally:
        if _owned_path(config_dir, temporary) is not None:
            with suppress(OSError):
                temporary.unlink(missing_ok=True)


def _same_prompt_interrupt(row: dict[str, Any], prompt: dict[str, Any]) -> bool:
    """Identify the SDK's transcript sentinel using its originating prompt id."""
    return (
        _role(row) == "user"
        and row.get("entrypoint") == prompt.get("entrypoint") == "sdk-py"
        and isinstance(prompt.get("promptId"), str)
        and bool(prompt["promptId"])
        and row.get("promptId") == prompt["promptId"]
        and row["_bridge_offset"] > prompt["_bridge_offset"]
        and _content(row) == [{"type": "text", "text": "[Request interrupted by user]"}]
    )


def withdraw_native_turn(
    config_dir: Path,
    native_session_id: str,
    prompt: str,
    *,
    anchor: dict[str, Any] | None = None,
) -> bool:
    """Remove only a newly appended, unanswered user turn after SDK shutdown.

    Args:
        config_dir: Owned config directory captured before SDK startup.
        native_session_id: Native session announced by that SDK invocation.
        prompt: Exact original text submitted for this invocation.
        anchor: Unmodified output of ``capture_native_turn_anchor``.

    Returns:
        Whether absence of the new native turn is confirmed. This includes an
        unchanged transcript when the SDK never persisted the prompt. Missing
        anchors, changed prefixes, multiple new prompts, malformed history, and
        any meaningful assistant/tool output return ``False`` without rewriting.
        Successful rewrites archive exact original bytes inside ``config_dir``.
    """
    config_dir = Path(config_dir).absolute()
    if (
        not _identifier(native_session_id)
        or not isinstance(prompt, str)
        or not isinstance(anchor, dict)
        or anchor.get("valid") is not True
        or anchor.get("version") != 1
        or anchor.get("config_dir") != str(config_dir)
        or anchor.get("native_session_id") not in (None, native_session_id)
        or not isinstance(anchor.get("files"), dict)
    ):
        return False
    warnings: list[str] = []
    path = _find_native(config_dir, native_session_id, warnings)
    if warnings:
        return False
    if path is None:
        return not anchor["files"] or (
            anchor.get("native_session_id") is None
            and not any(Path(name).stem == native_session_id for name in anchor["files"])
        )
    relative_path = str(path.relative_to(config_dir))
    if any(
        Path(name).stem == native_session_id and name != relative_path for name in anchor["files"]
    ):
        return False
    prior = anchor["files"].get(
        relative_path, {"size": 0, "sha256": hashlib.sha256(b"").hexdigest()}
    )
    try:
        data = _read_owned(config_dir, path)
        size = prior["size"]
        if (
            not isinstance(size, int)
            or size < 0
            or len(data) < size
            or hashlib.sha256(data[:size]).hexdigest() != prior["sha256"]
        ):
            return False
        rows = _parse(data, native_session_id, warnings)
        active = _active_rows(rows, warnings)
        if warnings:
            return False
        additions = [row for row in rows if row["_bridge_offset"] >= size]
        candidates = [row for row in additions if _main_row(row) and _prompt(row)]
        if candidates:
            prompt_row = candidates[0]
            candidates = [
                row
                for row in candidates
                if row is prompt_row
                or row not in active
                or not _same_prompt_interrupt(row, prompt_row)
            ]
        for row in additions:
            content = _content(row)
            if _tool_ids(row, "tool_use") or _tool_ids(row, "tool_result"):
                return False
            if _role(row) == "assistant" and content:
                return False
        if not candidates:
            return not any(
                isinstance(row.get("message"), dict) and _content(row) for row in additions
            )
        if len(candidates) != 1:
            return False
        candidate = candidates[0]
        content = _content(candidate)
        if (
            isinstance(content, list)
            and len(content) == 1
            and isinstance(content[0], dict)
            and content[0].get("type") == "text"
        ):
            content = content[0].get("text")
        if content != prompt or candidate not in active:
            return False
        if any(
            row.get("uuid") == candidate.get("uuid") for row in rows if row["_bridge_offset"] < size
        ):
            return False
        return _archive_and_replace(config_dir, path, data, data[: candidate["_bridge_offset"]])
    except (OSError, KeyError, TypeError, ValueError):
        return False
