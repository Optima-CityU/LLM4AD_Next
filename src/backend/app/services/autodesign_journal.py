"""Read-only build history and post-commit snapshots for AutoDesign.

One private SQLite file per workspace keeps the event and all its text blobs in
one local transaction. The application database is only queried for ownership,
lineage and committed metadata. Removing a workspace removes its history too.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
import uuid
from contextlib import ExitStack, closing, contextmanager
from datetime import UTC, datetime
from itertools import islice
from pathlib import Path, PurePosixPath

import yaml
from fastapi import HTTPException
from sqlalchemy import inspect
from sqlmodel import Session, col, select

from app import models
from app.services import paper_service

_KINDS = {"brief", "graph", "edit", "validate", "publish", "child", "parameters", "sync"}
_MAX_FILE = 256 * 1024
_MAX_TOTAL = 2 * 1024 * 1024
_MAX_FILES = 128
_MAX_ENTRIES = 2048
_MAX_EVENTS = 100
_MAX_FAMILY = 256
_MAX_JOURNAL = 4 * 1024 * 1024
_MAX_CONFIG = 64 * 1024
_REDACTED = "[redacted]"
_EXCLUDE = {"venv", "node_modules", "__pycache__", "__macosx", "runs", "logs", "validation.json"}
_CREDENTIAL = re.compile(
    r"(?i)api[-_ ]?key|auth(?:orization|[-_ ]?token)|password|passwd|secret|private[-_ ]?key|"
    r"access[-_ ]?key|credential|cookie|(?:^|[._ -])token$|(?:access|refresh|session|bearer)[-_ ]?token"
)
_ASSIGNMENT = re.compile(
    r"""(?i)(?:api[-_ ]?key|token|authorization|password|passwd|secret(?:[-_]key)?|private[-_ ]?key|"""
    r"""access[-_ ]?key|credentials?|cookie)["']?[ \t]*[:=][ \t]*([^\n\r]*)"""
)
_BINARY = re.compile(rb"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_TOKEN = re.compile(
    r"(?i)\b(?:bearer|basic)\s+\S+|\bsk-[\w-]{8,}|\bgh[pousr]_[\w-]{8,}|"
    r"\beyJ[\w-]+\.[\w-]+\.[\w-]+|\bAKIA[A-Z0-9]{16}\b|"
    r"(?<=://)[^\s:/@]+:[^\s/@]+@|(?<=[?&])(?:key|sig|signature)=[^&\s]+"
)


def _json(value) -> bytes:
    """Encode deterministic, finite JSON for hashing and persistence."""
    return json.dumps(
        value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode()


def _hash(data: bytes) -> str:
    """Hash only the public bytes of a snapshot for storage and retrieval."""
    return hashlib.sha256(data).hexdigest()


def _safe_text(value: str) -> str:
    """Mask recognizable credentials in free text, including URLs and headers."""
    if "PRIVATE KEY-----" in value:
        return _REDACTED
    # When a secret can span several lines, never expose the continuation.
    for match in _ASSIGNMENT.finditer(value):
        if not match[1] or match[1].startswith((">", "|", "'''", '"""', "\\", "{", "[")):
            return _REDACTED
    return _TOKEN.sub(_REDACTED, _ASSIGNMENT.sub(_REDACTED, value))


def _clean(value, depth=0):
    """Bound nested data and redact values before encoding or hashing."""
    if depth > 12:
        raise ValueError("Nested configuration exceeds the journal limit")
    if isinstance(value, dict):
        return {
            _safe_text(str(key)): (
                _REDACTED if _CREDENTIAL.search(str(key)) else _clean(item, depth + 1)
            )
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_clean(item, depth + 1) for item in value]
    if value is None or isinstance(value, bool | int | float):
        return value
    return _safe_text(str(value))


def _config(value) -> dict | None:
    """Return bounded, credential-free parameters or no comparable config."""
    try:
        if isinstance(value, dict):
            result = _clean(value)
            if len(_json(result)) <= _MAX_CONFIG:
                return result
    except (ValueError, RecursionError):
        pass
    return None


def _details(details: dict) -> dict:
    """Accept only public hook fields, never arbitrary prompts or tool payloads."""
    result = {}
    for field in ("title", "summary", "path", "seed", "parent_id", "resolution", "turn_id"):
        value = details.get(field)
        if isinstance(value, str) and value:
            if field == "path" and not _safe_path(value):
                continue
            result[field] = _safe_text(value[:4096])
    ordinal = details.get("ordinal")
    if type(ordinal) is int and ordinal >= 0:
        result["ordinal"] = ordinal
    changes = details.get("changes")
    if isinstance(changes, dict):
        pairs = {
            key: {"before": pair["before"], "after": pair["after"]}
            for key, pair in islice(changes.items(), 128)
            if isinstance(key, str)
            and not _CREDENTIAL.search(key)
            and isinstance(pair, dict)
            and "before" in pair
            and "after" in pair
        }
        if safe := _config(pairs):
            result["changes"] = safe
    return result


def _validation(report: dict) -> dict | None:
    """Keep real verifier outcomes, omitting storage paths, tracebacks and raw logs."""
    if not isinstance(report.get("status"), str):
        return None
    result = {"status": _safe_text(report["status"][:64]), "checks": []}
    for key in ("error", "project_revision"):
        if isinstance(report.get(key), str):
            result[key] = _safe_text(report[key][:4096])
    checks = report.get("checks")
    if isinstance(checks, list):
        for check in checks[:32]:
            if isinstance(check, dict):
                result["checks"].append(
                    {
                        key: _safe_text(check[key][:1024])
                        for key in ("id", "name", "status", "error", "message")
                        if isinstance(check.get(key), str)
                    }
                )
    return result


def _safe_path(name: str) -> bool:
    """Accept exact visible relative names, never host paths or dot segments."""
    path = PurePosixPath(name)
    return (
        0 < len(name) <= 512
        and bool(path.parts)
        and path.as_posix() == name
        and not path.is_absolute()
        and "\\" not in name
        and ":" not in name
        and name.isprintable()
        and not any(part.startswith(".") or part.lower() in _EXCLUDE for part in path.parts)
        and path.suffix.lower() not in {".pyc", ".pyo", ".pem", ".key", ".p12", ".pfx", ".jks"}
        and path.stem.lower() not in {"id_rsa", "id_ed25519", "id_ecdsa"}
        and not _CREDENTIAL.search(path.stem)
        and _safe_text(name) == name
    )


def _root(user_id: uuid.UUID, workspace_id: uuid.UUID) -> Path:
    """Validate even the workspace ancestors before following a private path."""
    root = paper_service.paper_workspace_root(user_id, workspace_id).absolute()
    if any(part.is_symlink() for part in (root, *list(root.parents)[:2])):
        raise HTTPException(400, "Invalid AutoDesign workspace path")
    return root


def _parse_config(text: str) -> dict | None:
    """Reject YAML aliases before constructing a potentially recursive value."""
    try:
        if any(isinstance(token, yaml.tokens.AliasToken) for token in yaml.scan(text)):
            return None
        parsed = yaml.safe_load(text)
        return parsed if isinstance(parsed, dict) else None
    except (yaml.YAMLError, ValueError, RecursionError):
        return None


def _project_path(root: Path, project: Path, task, published_path: str | None) -> str:
    """Check the host boundary and reject unrelated canonical draft directories."""
    base = root / "source/draft"
    if not project.is_absolute() or not project.is_relative_to(base):
        raise HTTPException(400, "Select an owned draft project")
    relative = project.relative_to(root / "source").as_posix()
    if not _safe_path(relative):
        raise HTTPException(400, "Invalid draft project")
    if project != base:
        try:
            folder = uuid.UUID(project.relative_to(base).parts[0])
        except ValueError:
            return relative
        # A newly published child can still use its verified parent's directory.
        if task and folder != task.id and published_path != "/workspace/source/" + relative:
            raise HTTPException(404, "Draft outside the selected task")
    return relative


def _capture(root: Path, relative: str, expected: dict | None) -> tuple[dict, dict[str, bytes]]:
    """Walk a bounded draft with no-follow descriptors and regular single-link files."""
    blobs: dict[str, bytes] = {}
    files = []
    config = None
    truncated = changed = False
    remaining = _MAX_ENTRIES
    budget = _MAX_TOTAL
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY

    def visit(directory: int, prefix: str, depth: int) -> None:
        nonlocal budget, config, truncated, remaining, changed
        with os.scandir(directory) as stream:
            names = [entry.name for entry in islice(stream, remaining + 1)]
        if depth == 0 and relative == "draft" and "config.yaml" not in names:
            raise HTTPException(400, "Select one draft project")
        if len(names) > remaining:
            truncated = True
            names = names[:remaining]
        remaining -= len(names)
        for name in sorted(names, key=lambda item: (item != "config.yaml", item)):
            path = prefix + name
            if not _safe_path(path):
                continue
            if len(files) >= _MAX_FILES or budget <= 0:
                truncated = True
                break
            info = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                if depth == 0 and relative == "draft" and re.fullmatch(r"[0-9a-fA-F-]{36}", name):
                    truncated = True
                    continue
                if depth >= 12 or remaining <= 0:
                    truncated = True
                    continue
                sub = os.open(name, flags, dir_fd=directory)
                try:
                    visit(sub, path + "/", depth + 1)
                finally:
                    os.close(sub)
                continue
            limit = min(_MAX_FILE, budget)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
                truncated = True
                continue
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            with os.fdopen(fd, "rb") as stream:
                opened = os.fstat(fd)
                if not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1:
                    truncated = True
                    continue
                raw = stream.read(limit + 1)
            budget -= len(raw)
            if expected is not None and expected.get(path) != _hash(raw):
                changed = True
            if len(raw) > limit or _BINARY.search(raw):
                truncated = True
                continue
            try:
                text = raw.decode()
            except UnicodeDecodeError:
                truncated = True
                continue
            if path == "config.yaml":
                parsed = _parse_config(text)
                config = _config(parsed)
                if parsed is not None and parsed != config:
                    text = (
                        yaml.safe_dump(config, allow_unicode=True)
                        if config is not None
                        else _REDACTED
                    )
            content = _safe_text(text).encode()
            if len(content) > _MAX_FILE:
                truncated = True
                continue
            digest = _hash(content)
            blobs[digest] = content
            files.append({"path": path, "size": len(content), "sha256": digest})

    try:
        with ExitStack() as stack:
            parent = None
            for name in (root, "source", *PurePosixPath(relative).parts):
                parent = os.open(name, flags, dir_fd=parent)
                stack.callback(os.close, parent)
            visit(parent, "", 0)
    except OSError as exc:
        raise HTTPException(400, "Draft project unavailable or unsafe") from exc
    files.sort(key=lambda file: file["path"])
    if expected is not None:
        names = {item["path"] for item in files}
        if not truncated and any(name not in names and _safe_path(name) for name in expected):
            changed = True
        truncated |= len(expected) != len(files)
    # A race after validation must not attach newly edited bytes to a passed check.
    if changed:
        files, blobs, config, truncated = [], {}, None, True
    return {
        "project_path": relative,
        "files": files,
        "revision": None if changed else _hash(_json(files)),
        "config": config,
        "truncated": truncated,
    }, blobs


@contextmanager
def _store(root: Path, *, write: bool = False):
    """Open a backend-private store, without creating paths on a history GET."""
    directory = root / ".autodesign-journal"
    path = directory / "history.sqlite3"
    try:
        if write:
            directory.mkdir(mode=0o700, exist_ok=True, parents=True)
        elif not directory.exists() and not directory.is_symlink():
            yield None
            return
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise HTTPException(409, "Invalid journal directory")
        for suffix in ("", "-journal", "-shm", "-wal"):
            item = path.with_name(path.name + suffix)
            try:
                info = item.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
                raise HTTPException(409, "Invalid journal file")
        if not write and not path.exists():
            yield None
            return
        uri = path.as_uri() + ("?mode=rwc" if write else "?mode=ro")
        with closing(sqlite3.connect(uri, uri=True, timeout=3)) as store, store:
            store.execute("PRAGMA trusted_schema = OFF")
            store.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 1024 * 1024)
            if write:
                store.execute("BEGIN IMMEDIATE")
                store.execute(
                    "CREATE TABLE IF NOT EXISTS blobs (digest TEXT PRIMARY KEY, content BLOB NOT NULL)"
                )
                store.execute(
                    "CREATE TABLE IF NOT EXISTS events ("
                    "seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, task TEXT NOT NULL, "
                    "created TEXT NOT NULL, fingerprint TEXT NOT NULL, payload BLOB NOT NULL)"
                )
                store.execute("CREATE INDEX IF NOT EXISTS version ON events(task, seq)")
            yield store
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "AutoDesign journal unavailable") from exc


def _owner_id(user: models.User) -> uuid.UUID:
    """Get an expired user's primary key without implicitly reloading the row."""
    state = inspect(user, raiseerr=False)
    return state.identity[0] if state is not None and state.identity else user.id


@contextmanager
def _lookup(db: Session):
    """Read committed metadata without flushing or reopening the caller's transaction."""
    if db.in_transaction():
        with db.no_autoflush:
            yield db
    else:
        with Session(db.get_bind()) as reader:
            yield reader


def _scope(db: Session, user_id, workspace_id, task_id):
    """Authorize the exact owner and require compatible persisted bindings."""
    if not task_id and not workspace_id:
        raise HTTPException(422, "Select a task or design workspace")
    binding = None
    if workspace_id:
        binding = db.exec(
            select(models.AutoDesignSession.task_id, models.AutoDesignSession.project_id)
            .join(
                models.PaperWorkspace,
                models.AutoDesignSession.workspace_id == models.PaperWorkspace.id,
            )
            .where(
                models.AutoDesignSession.workspace_id == workspace_id,
                models.PaperWorkspace.user_id == user_id,
                models.PaperWorkspace.mode == "autodesign",
            )
        ).first()
        if binding is None or (task_id and binding.task_id is None):
            raise HTTPException(404, "AutoDesign session not found")
        task_id = task_id or binding.task_id
    if task_id is None:
        return None
    task = db.exec(
        select(models.Task.id, models.Task.project_id, models.Task.group_id)
        .join(models.Project, models.Project.id == models.Task.project_id)
        .where(models.Task.id == task_id, models.Project.user_id == user_id)
    ).first()
    if task is None:
        raise HTTPException(404, "AutoDesign task not found")
    if binding:
        root_id = task.group_id or task.id
        anchor = db.exec(
            select(models.Task.id).where(
                models.Task.id == binding.task_id,
                models.Task.project_id == task.project_id,
                (models.Task.id == root_id) | (models.Task.group_id == root_id),
            )
        ).first()
        if not anchor or binding.project_id not in {None, task.project_id}:
            raise HTTPException(404, "Task outside this experiment family")
    return task


def _insert(root: Path, event: dict, blobs: dict[str, bytes], details: dict) -> dict:
    """Serialize check-and-insert across workers, rolling back blobs on failure."""
    key = details.get("idempotency_key")
    fingerprint = _hash(_json([event, details.get("studio_revision")]))
    task = event["task_id"] or ""
    namespace = uuid.UUID(event["workspace_id"])
    event_id = str(
        uuid.uuid5(namespace, _json([task, event["kind"], key]).decode()) if key else uuid.uuid4()
    )
    with _store(root, write=True) as store:
        previous = store.execute(
            "SELECT id, fingerprint, payload FROM events WHERE task = ? ORDER BY seq DESC LIMIT 1",
            (task,),
        ).fetchone()
        if key:
            existing = store.execute(
                "SELECT fingerprint, payload FROM events WHERE id = ?", (event_id,)
            ).fetchone()
            if existing:
                if existing[0] != fingerprint:
                    raise HTTPException(409, "Journal key already used for another change")
                return json.loads(existing[1])
        elif previous and previous[1] == fingerprint:
            return json.loads(previous[2])
        event.update(
            id=event_id,
            previous_event_id=previous[0] if previous else None,
            created_at=datetime.now(UTC).isoformat(),
        )
        store.executemany("INSERT OR IGNORE INTO blobs(digest,content) VALUES (?,?)", blobs.items())
        store.execute(
            "INSERT INTO events(id,task,created,fingerprint,payload) VALUES (?,?,?,?,?)",
            (event_id, task, event["created_at"], fingerprint, _json(event)),
        )
    return event


def record_event(
    db: Session,
    current_user: models.User,
    workspace_id: uuid.UUID,
    kind: str,
    *,
    task_id: uuid.UUID | None = None,
    project: Path | None = None,
    details: dict | None = None,
) -> dict:
    """Record a single committed milestone without changing the application session.

    Args:
        db: Application session for owner and binding lookups only.
        current_user: Workspace owner.
        workspace_id: Original conversation workspace, including for a new child.
        kind: Successful operation or attempted verification.
        task_id: Exact version affected, defaulting to the bound task.
        project: Absolute path to the draft directory, if available.
        details: Public annotations and an optional private idempotency key.

    Returns:
        The stored event, or the original event for an identical retry.
    """
    if kind not in _KINDS or workspace_id is None:
        raise HTTPException(422, "Choose a supported design milestone and workspace")
    details = details or {}
    owner = _owner_id(current_user)
    with _lookup(db) as reader:
        task = _scope(reader, owner, workspace_id, task_id)
        report, published_path = {}, None
        if project is not None or kind in {"validate", "publish"}:
            published, validation = reader.exec(
                select(
                    models.AutoDesignSession.published_task_id,
                    models.AutoDesignSession.validation_report,
                ).where(models.AutoDesignSession.workspace_id == workspace_id)
            ).one()
            if task and published == task.id:
                published_path = validation.get("project_path")
            if kind in {"validate", "publish"} and validation.get("source_task_id") in (
                None,
                str(task.id) if task else None,
            ):
                report = validation
        snapshot = {
            "project_path": None,
            "revision": None,
            "files": [],
            "config": None,
            "truncated": False,
        }
        if task and project is None:
            snapshot["config"] = _config(
                reader.exec(select(models.Task.input_args).where(models.Task.id == task.id)).one()
            )
    root = _root(owner, workspace_id)
    blobs = {}
    if project is not None:
        relative = _project_path(root, project, task, published_path)
        if report.get("project_path") not in (None, "/workspace/source/" + relative):
            report = {}
        expected = report.get("files_sha256") if report.get("status") == "passed" else None
        snapshot, blobs = _capture(root, relative, expected if isinstance(expected, dict) else None)
    event = {
        "workspace_id": str(workspace_id),
        "task_id": str(task.id) if task else None,
        "kind": kind,
        **snapshot,
        "details": _details(details),
        "validation": _validation(report),
    }
    return _insert(root, event, blobs, details)


def _variant(row) -> dict:
    """Describe a family member without selecting raw task configuration."""
    return {
        "id": str(row.id),
        "name": _safe_text(row.name),
        "tag": _safe_text(row.tag) if row.tag is not None else None,
        "status": str(row.status),
        "group_id": str(row.group_id) if row.group_id else None,
        "parent_id": str(row.parent_id) if row.parent_id else None,
        "created_at": row.created_time.replace(tzinfo=UTC).isoformat(),
        "version_time": row.version_time.replace(tzinfo=UTC).isoformat(),
    }


def _family(db: Session, owner, task):
    """Find the root, variants and all owned sessions that could have built one."""
    root = task.group_id or task.id
    model = models.Task
    variants = db.exec(
        select(
            model.id,
            model.name,
            model.tag,
            model.status,
            model.parent_id,
            model.group_id,
            model.created_time,
            model.version_time,
        )
        .where(model.project_id == task.project_id, (model.id == root) | (model.group_id == root))
        .order_by(
            (col(model.id) == root).desc(),
            (col(model.id) == task.id).desc(),
            model.created_time,
            model.id,
        )
        .limit(_MAX_FAMILY + 1)
    ).all()
    truncated = len(variants) > _MAX_FAMILY
    variants = variants[:_MAX_FAMILY]
    sessions = db.exec(
        select(models.AutoDesignSession.workspace_id, models.AutoDesignSession.task_id)
        .join(
            models.PaperWorkspace, models.PaperWorkspace.id == models.AutoDesignSession.workspace_id
        )
        .where(
            models.PaperWorkspace.user_id == owner,
            models.PaperWorkspace.mode == "autodesign",
            (models.AutoDesignSession.project_id == task.project_id)
            | col(models.AutoDesignSession.project_id).is_(None),
            col(models.AutoDesignSession.task_id).in_([row.id for row in variants]),
        )
    ).all()
    parents = {row.id: row.parent_id for row in variants}
    ancestors = []
    node = task.id
    while node in parents and node not in ancestors:
        ancestors.append(node)
        node = parents[node]
    if root in parents and root not in ancestors:
        ancestors.append(root)
    return (
        [
            _variant(row)
            for row in sorted(
                variants, key=lambda item: (item.id != root, item.created_time, str(item.id))
            )
        ],
        {workspace: str(bound) for workspace, bound in sessions},
        [str(item) for item in ancestors],
        truncated,
    )


def _sources(owner, sessions, ancestors):
    """Choose only one provenance, preferring exact history over any ancestor."""
    candidates = {}
    allowed = ["", *(ancestor for ancestor in ancestors if ancestor)]
    placeholders = ",".join("?" for _ in allowed)
    for workspace, bound in sessions.items():
        with _store(_root(owner, workspace)) as store:
            if store is None:
                continue
            for (origin,) in store.execute(
                f"SELECT DISTINCT task FROM events WHERE task IN ({placeholders})", allowed
            ):
                source = origin or bound
                if source in ancestors:
                    candidates.setdefault(source, {}).setdefault(workspace, []).append(origin)
    for source in ancestors:
        if source in candidates:
            return source, candidates[source]
    return None, {}


def _events(owner, sources, event_id=None):
    """Load the newest bounded page or an individual older authorized event."""
    rows = []
    for workspace, origins in sources.items():
        with _store(_root(owner, workspace)) as store:
            if store is None:
                continue
            params = (origins[0], origins[-1])
            if event_id is not None:
                cursor = store.execute(
                    "SELECT id, created, length(payload) FROM events WHERE task IN (?,?) AND id = ?",
                    (*params, event_id),
                )
            else:
                cursor = store.execute(
                    "SELECT id, created, length(payload) FROM events WHERE task IN (?,?) ORDER BY seq DESC LIMIT ?",
                    (*params, _MAX_EVENTS + 1),
                )
            rows.extend((created, workspace, key, size) for key, created, size in cursor)
    events = []
    remaining = _MAX_JOURNAL
    with ExitStack() as stack:
        stores = {}
        for _, workspace, key, size in sorted(rows, reverse=True):
            if len(events) >= _MAX_EVENTS or size > remaining:
                break
            if workspace not in stores:
                stores[workspace] = stack.enter_context(_store(_root(owner, workspace)))
            store = stores[workspace]
            result = (
                store
                and store.execute("SELECT payload FROM events WHERE id = ?", (key,)).fetchone()
            )
            if not result:
                raise HTTPException(409, "Journal changed during read")
            try:
                event = json.loads(result[0])
            except (ValueError, RecursionError) as exc:
                raise HTTPException(409, "Invalid journal event") from exc
            if (
                not isinstance(event, dict)
                or event.get("id") != key
                or event.get("workspace_id") != str(workspace)
                or (event.get("task_id") or "") not in sources[workspace]
            ):
                raise HTTPException(409, "Invalid journal event")
            events.append(event)
            remaining -= size
    events.reverse()
    snapshots = {}
    for event in events:
        # A brief or graph can arrive between edits. Compare the same draft,
        # without suggesting that switching projects removed unrelated files.
        scope = (event["workspace_id"], event["project_path"])
        event["previous_event_id"] = snapshots.get(scope)
        if event["revision"] or event["project_path"] is None:
            snapshots[scope] = event["id"]
    return events, len(rows) > len(events)


def _history(db: Session, current_user, task_id, workspace_id, event_id=None) -> dict:
    """Resolve the same visible history for timeline reads and file lookups."""
    owner = _owner_id(current_user)
    with _lookup(db) as reader:
        task = _scope(reader, owner, workspace_id, task_id)
        if task:
            variants, sessions, ancestors, truncated = _family(reader, owner, task)
        else:
            variants, sessions, ancestors, truncated = [], {workspace_id: None}, [None], False
    source, sources = _sources(owner, sessions, ancestors)
    events, more = _events(owner, sources, event_id)
    if not task:
        provenance = "draft"
    elif source is None:
        provenance = "legacy"
    elif source != str(task.id):
        provenance = "inherited"
    else:
        provenance = "exact" if any(source in origins for origins in sources.values()) else "draft"
    return {
        "task_id": str(task.id) if task else None,
        "workspace_id": (
            str(workspace_id) if workspace_id else events[-1]["workspace_id"] if events else None
        ),
        "root_task_id": str(task.group_id or task.id) if task else None,
        "source_task_id": source,
        "provenance": provenance,
        "variants": variants,
        "events": events,
        "truncated": truncated or more,
    }


def read_journal(
    db: Session,
    current_user: models.User,
    *,
    task_id: uuid.UUID | None = None,
    workspace_id: uuid.UUID | None = None,
) -> dict:
    """Read build milestones without creating a workspace or starting a runtime.

    Args:
        db: Application session used for authorization and family metadata.
        current_user: Signed-in owner.
        task_id: Version selected in history.
        workspace_id: Draft session or a second constraint on the task family.

    Returns:
        Actual lineage and a bounded oldest-first timeline with explicit provenance.
    """
    return _history(db, current_user, task_id, workspace_id)


def read_snapshot(
    db: Session,
    current_user: models.User,
    *,
    event_id: str,
    path: str,
    task_id: uuid.UUID | None = None,
    workspace_id: uuid.UUID | None = None,
) -> dict:
    """Read only an exact public path from an authorized immutable event.

    Args:
        db: Application session used to resolve the selected version.
        current_user: Signed-in owner.
        event_id: Opaque journal event identifier.
        path: Exact project-relative manifest entry.
        task_id: Selected task or inherited history consumer.
        workspace_id: Optional workspace binding, required before publication.

    Returns:
        UTF-8 text and digest of the verified stored bytes.
    """
    if not _safe_path(path):
        raise HTTPException(400, "Invalid snapshot path")
    if len(str(event_id)) != 36:
        raise HTTPException(404, "Snapshot not found")
    items = _history(db, current_user, task_id, workspace_id, str(event_id))["events"]
    if len(items) != 1:
        raise HTTPException(404, "Snapshot not found")
    event = items[0]
    file = next((entry for entry in event["files"] if entry["path"] == path), None)
    if file is None:
        raise HTTPException(404, "Snapshot file not found")
    with _store(_root(_owner_id(current_user), uuid.UUID(event["workspace_id"]))) as store:
        blob = (
            store
            and store.execute(
                "SELECT content FROM blobs WHERE digest = ? AND length(content) <= ?",
                (file["sha256"], _MAX_FILE),
            ).fetchone()
        )
    if not blob or len(blob[0]) != file["size"] or _hash(blob[0]) != file["sha256"]:
        raise HTTPException(409, "Snapshot content unavailable")
    return {"event_id": event["id"], **file, "content": blob[0].decode()}
