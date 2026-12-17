"""Capture and restore passive evidence for exactly one evolution version."""

from __future__ import annotations

import hashlib
import os
import re
import time
import uuid
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from graphlib import TopologicalSorter
from io import BytesIO
from itertools import chain
from pathlib import Path

from llm4ad.evaluator.records import open_owned_file, owned_directory
from sqlalchemy import Text, cast, func
from sqlmodel import Session, select

from app import models
from app.core.config import settings
from app.services import evolution_archive_history_git as git
from app.services import evolution_archive_history_records as records
from app.utils.log_persist import PROMOTED_KEYS

_RUN = "llm4ad/run"
_MAX_FILE = 16 * 1024 * 1024
_MAX_EVENT = 2 * 1024 * 1024
_MAX_EVENTS = 50_000
_MAX_SECONDS = 120
_BEST = r"results/best/(?:pareto/[0-9]{1,8}/)?"
_EVENTS = {"history/events.jsonl": records.HISTORY_EVENTS, "logs/events.jsonl": records.LOG_EVENTS}
_GRAPH_EVENTS = {"generated", "migration"}


def _location(name: str) -> tuple[str, str | None]:
    """Map a narrow archive allowlist to fixed staging locations, never config paths."""
    if not records.safe_path(name):
        raise ValueError("Unsafe history path")
    if name in _EVENTS:
        return "events", None
    if name == "results/reports.json":
        return "reports", None
    if name == "history/final_state.json":
        return "state", ".final_state.json"
    if name == "history/state/evolution_state.json":
        return "state", f"{_RUN}/state/evolution_state.json"
    if name in {f"git/{key}.json" for key in git.REPOSITORIES}:
        return "git", f"offline-git/{Path(name).name}"
    if re.fullmatch(r"logs/files/[^/]+\.(?:log|txt|jsonl)", name):
        return ("log_stream" if name.endswith(".jsonl") else "log"), f"{_RUN}/logs/{Path(name).name}"
    target = f"{_RUN}/{name.split('/', 1)[-1]}"
    if re.fullmatch(_BEST + r"metadata\.json", name):
        return "best", target
    if re.fullmatch(_BEST + r"summary\.txt", name):
        return "summary", target
    generated = bool(re.fullmatch(r"history/generated/[^/]+", name))
    if generated:
        return records.generated_kind(name), target
    if re.fullmatch(_BEST + r"code/.+", name):
        return records.source_kind(name), target
    raise ValueError("Unsupported history file")


def _directory(name: str) -> bool:
    return name in {
        "results",
        "results/best",
        "results/best/pareto",
        "history",
        "history/generated",
        "history/state",
        "logs",
        "logs/files",
        "git",
    } or bool(re.fullmatch(_BEST + r"code(?:/.*)?|results/best/pareto/[0-9]{1,8}", name))


def _root(path: Path, *, empty: bool = False) -> None:
    """Require a private, real staging directory with no redirected ancestors."""
    if any(parent.is_symlink() for parent in (path, *path.parents)):
        raise ValueError("Linked history directory")
    if empty and not path.exists():
        path.mkdir(mode=0o700)
    if not path.is_dir() or empty and any(path.iterdir()):
        raise ValueError("Invalid history directory")


def _write(root: Path, name: str, body: bytes) -> None:
    """Install a new non-executable file only in the private staging directory."""
    path = root / name
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with owned_directory(path.parent, root) as directory:
        fd = os.open(
            path.name if directory is not None else path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=directory
        )
        with os.fdopen(fd, "wb") as output:
            output.write(body)


@dataclass
class _Reader:
    """Share limits across filesystem inputs, DB rows and all requested groups."""

    root: Path
    workspace: Path = field(init=False, repr=False)
    strict: bool = False
    deadline: float = field(default_factory=lambda: time.monotonic() + _MAX_SECONDS)
    remaining: int = field(default_factory=lambda: settings.EVOLUTION_ARCHIVE_MAX_MB * 1024**2)
    entries: int = 0
    group: str = ""
    warnings: set[str] = field(default_factory=set)
    check_cancelled: Callable[[], None] | None = None

    def check(self, size: int = 0) -> None:
        if self.check_cancelled is not None:
            self.check_cancelled()
        self.remaining -= size
        if (
            self.remaining < 0
            or self.entries > settings.EVOLUTION_ARCHIVE_MAX_FILES
            or time.monotonic() > self.deadline
        ):
            raise ValueError("History read limit exceeded")

    def skip(self) -> None:
        if self.strict:
            raise ValueError("Unsafe or invalid history member")
        self.warnings.add(f"partial_{self.group}")

    def skip_event(self, kind: str) -> None:
        """Never silently truncate the graph when the user selected evolution history."""
        if kind in _GRAPH_EVENTS:
            raise ValueError("Incomplete evolution graph")
        self.skip()

    def read(self, path: Path) -> bytes | None:
        """Pin all ancestors, reject hardlinks and detect changes during a read."""
        self.check()
        try:
            with open_owned_file(path, self.root) as stream:
                info = os.fstat(stream.fileno())
                if info.st_nlink != 1 or info.st_size > _MAX_FILE or info.st_size > self.remaining:
                    self.skip()
                    return None
                body = stream.read(info.st_size + 1)
                after = os.fstat(stream.fileno())
                if len(body) != info.st_size or info.st_mtime_ns != after.st_mtime_ns or after.st_nlink != 1:
                    self.skip()
                    return None
        except FileNotFoundError:
            if self.strict:
                raise ValueError("Missing history member") from None
            return None
        except (OSError, ValueError):
            self.skip()
            return None
        self.check(len(body))
        return body

    def files(self, root: Path, prefix: str = "") -> Iterable[Path]:
        """Walk only expected directories, bounding ignored entries as well as files."""
        pending = [root]
        while pending:
            path = pending.pop()
            selected = []
            names = set()
            try:
                with (
                    owned_directory(path, self.root) as directory,
                    os.scandir(directory if directory is not None else path) as entries,
                ):
                    for item in entries:
                        self.entries += 1
                        self.check()
                        child = path / item.name
                        name = prefix + child.relative_to(root).as_posix()
                        if not records.safe_path(name) or item.name.casefold() in names:
                            self.skip()
                            continue
                        names.add(item.name.casefold())
                        if item.is_file(follow_symlinks=False):
                            selected.append(child)
                        elif item.is_dir(follow_symlinks=False) and (self.group == "git" or _directory(name)):
                            pending.append(child)
                        else:
                            self.skip()
            except FileNotFoundError:
                if self.strict:
                    raise ValueError("Missing history directory") from None
            except OSError:
                self.skip()
            yield from sorted(selected)


def _stream(body: bytes, allowed: set[str], *, native: bool = False) -> Iterable[dict]:
    """Decode bounded structured streams without trusting event kinds or envelopes."""
    if not body:
        raise ValueError("Empty event stream")
    for index, line in enumerate(BytesIO(body)):
        if index >= _MAX_EVENTS or len(line) > _MAX_EVENT:
            raise ValueError("Invalid event length")
        item = records.decode(line, native=native)
        clean = records.event(item)
        if clean["type"] not in allowed or not native and clean != item:
            raise ValueError("Invalid history event")
        yield clean


def _artifact(
    kind: str, body: bytes, *, native: bool, on_omission: Callable[[], None] | None = None
) -> tuple[bytes, dict | None]:
    """Sanitize locally produced data and reject non-canonical fields on import."""
    if kind == "log_stream":
        lines = _stream(body, records.LOG_EVENTS, native=native)
        return b"".join(records.encode(item) + b"\n" for item in lines), None
    if kind in {"code", "summary", "document", "log"}:
        text = body.decode("utf-8")
        if "\0" in text:
            raise ValueError("Binary history is unsupported")
        clean = records.source_text(text) if kind == "code" else records.public_text(text)
        if clean != text and not native:
            raise ValueError("Unsafe history text")
        return clean.encode(), None
    original = records.decode(body, native=native)
    if kind in {"best", "generated"}:
        data = records.candidate(original, on_omission=on_omission if native else None)
    elif kind == "state":
        data = records.state(original)
    elif kind == "reports":
        data = {key: records.report(key, value) for key, value in original.items()}
    elif kind == "git":
        data = git.repository(original)
    else:
        raise ValueError("Invalid archive member")
    if not data or not native and data != original:
        raise ValueError("Unexpected history fields")
    return records.encode(data), data


def _raw_companion(item: dict) -> bool:
    """Recognize the scanner's extra Algorithm.write visualization records only."""
    name = item.get("file_name")
    data = item.get("data")
    return (
        item.get("type") == "generated"
        and isinstance(name, str)
        and re.fullmatch(r"[^/\\]+_raw_[0-9]+_[0-9]+\.json", name) is not None
        and isinstance(data, dict)
        and "id" not in data
    )


def _scored(data: dict) -> bool:
    """Keep measured zero distinct from an unevaluated placeholder."""
    return (data.get("evaluation") or {}).get("score") is not None


def _fill_placeholder(previous: dict, measured: dict) -> None:
    """Retain known lineage and event time when the measurement is sparse."""
    if "timestamp" in previous:
        measured["timestamp"] = previous["timestamp"]
    data = measured["data"]
    if "generation" not in data and measured["file_name"] == f"gen_0_{data['id']}.json":
        measured["file_name"] = previous["file_name"]
    for field_name in ("generation", "island_id", "island", "parent_ids", "name"):
        if field_name not in data and field_name in previous["data"]:
            data[field_name] = previous["data"][field_name]


def _events(db: Session, task: models.Task, reader: _Reader, types: set[str]) -> Iterable[tuple[dict, bool]]:
    """Yield SQL events first, then mark optional worker copies for reconciliation."""
    log = models.TaskLog
    query = (
        select(
            log.type,
            log.timestamp,
            log.created_time,
            log.level,
            func.substr(log.message, 1, _MAX_EVENT + 1),
            func.substr(cast(log.data, Text), 1, _MAX_EVENT + 1),
        )
        .where(log.task_id == task.id, log.type.in_(types))
        .order_by(func.coalesce(log.timestamp, log.created_time).desc(), log.id.desc())
        .limit(_MAX_EVENTS + 1)
        .execution_options(yield_per=8)
    )
    found = False
    for index, (kind, timestamp, created, level, message, payload) in enumerate(db.exec(query)):
        found = True
        reader.check(len(payload or "") + len(message or ""))
        if index >= _MAX_EVENTS and types & _GRAPH_EVENTS:
            raise ValueError("Evolution graph event limit exceeded")
        if index >= _MAX_EVENTS or len(payload or "") + len(message or "") > _MAX_EVENT:
            reader.skip_event(kind)
            continue
        try:
            data = records.decode(payload.encode(), native=True) if payload and payload != "null" else {}
            if kind in {"generated", "summary", "final_state"} and "data" not in data:
                data = {"data": data, "file_name": data.get("file_name")}
            data.update(type=kind, timestamp=(timestamp or created).isoformat(), level=level, message=message)
            if _raw_companion(data):
                reader.skip()
                continue
            yield records.event(data, on_omission=reader.skip), False
        except ValueError:
            reader.skip_event(kind)
    # Redis eviction can leave a terminal task with just the tail of a run.
    # Supplement only graph records, never duplicate diagnostics or summaries.
    if found:
        types = types & _GRAPH_EVENTS
    if not types:
        return
    saved = reader.read(reader.workspace / ".events.jsonl") or b""
    if saved.count(b"\n") > _MAX_EVENTS or saved.count(b"\r") > _MAX_EVENTS:
        reader.skip()
        return
    for raw in reversed(saved.splitlines()):
        reader.check()
        if len(raw) > _MAX_EVENT:
            reader.skip()
            continue
        try:
            item = records.decode(raw, native=True)
            if isinstance(item.get("type"), str) and item["type"] in types:
                if _raw_companion(item):
                    reader.skip()
                    continue
                item.setdefault("timestamp", task.updated_time.isoformat())
                yield records.event(item, on_omission=reader.skip), True
        except ValueError:
            reader.skip()


def _capture_events(db: Session, task: models.Task, reader: _Reader, name: str) -> bytes:
    """Keep the last scored event per node, falling back to the last placeholder."""
    lines: list[bytes] = []
    total = 0
    # The graph reader ignores unscored duplicates after evaluation. We read
    # newest first, so an older measurement can replace a pending placeholder.
    seen: dict[str, int | None] = {}
    migrants: set[str] = set()
    for item, backup in _events(db, task, reader, _EVENTS[name]):
        placeholder = None
        if item["type"] == "generated":
            identity = item["data"]["id"]
            scored = _scored(item["data"])
            if identity in seen:
                placeholder = seen[identity]
                if not scored or placeholder is None:
                    continue
                if backup:
                    _fill_placeholder(records.decode(lines[placeholder]), item)
        elif item["type"] == "migration":
            fresh = {m["id"]: m for m in item["migrants"] if m["id"] not in migrants}
            if not fresh:
                continue
            item["migrants"] = list(fresh.values())
        line = records.encode(item) + b"\n"
        size = total + len(line) - (len(lines[placeholder]) if placeholder is not None else 0)
        if len(line) > _MAX_EVENT or size > _MAX_FILE or len(lines) >= _MAX_EVENTS:
            if backup:
                reader.skip()
            else:
                reader.skip_event(item["type"])
            continue
        if item["type"] == "generated":
            if placeholder is not None:
                if backup:
                    lines[placeholder] = line
                    seen[identity] = None
                    total = size
                    continue
                lines[placeholder] = b""
            seen[identity] = None if scored else len(lines)
        elif item["type"] == "migration":
            migrants.update(fresh)
        total = size
        lines.append(line)
    return b"".join(reversed(lines))


def _capture_git(reader: _Reader, task: models.Task) -> Iterable[tuple[str, bytes]]:
    """Look only inside the selected version, including its configured candidate folder."""
    workspace = reader.workspace
    roots = {"workspace": workspace, "run": workspace / _RUN, "repo": workspace / _RUN / "repo"}
    vcs = (task.input_args or {}).get("version_control")
    local = vcs.get("local_path") if isinstance(vcs, dict) else None
    if isinstance(local, str):
        name = local.removeprefix("/task/data/").removeprefix("./").rstrip("/")
        if records.safe_path(name) and workspace / name not in roots.values():
            roots["candidate"] = workspace / name
    for key in sorted(git.REPOSITORIES):
        try:
            data = None
            if key in roots:
                data, incomplete = git.capture(roots[key] / ".git", reader.read, reader.files)
                if incomplete:
                    reader.skip()
            if data:
                yield f"git/{key}.json", records.encode(data)
            elif saved := reader.read(workspace / "offline-git" / f"{key}.json"):
                yield f"git/{key}.json", _artifact("git", saved, native=False)[0]
        except ValueError:
            reader.skip()


def _capture_group(db: Session, task: models.Task, reader: _Reader) -> Iterable[tuple[str, bytes]]:
    """Collect a group without enumerating any unselected output directories."""
    group = reader.group
    if group == "git":
        yield from _capture_git(reader, task)
        return
    run = reader.workspace / _RUN
    if group == "results":
        reports = {}
        if isinstance(task.reports, dict):
            for key, entry in task.reports.items():
                try:
                    if not isinstance(entry, dict):
                        raise ValueError("Invalid saved report")
                    item = {
                        "created_at": task.created_time.isoformat(),
                        "updated_at": task.updated_time.isoformat(),
                        **entry,
                    }
                    if key == "summary":
                        item.setdefault("status", "completed")
                    reports[key] = records.report(key, item)
                except ValueError:
                    reader.skip()
        if reports:
            yield "results/reports.json", records.encode(reports)
    else:
        name = f"{group}/events.jsonl"
        if events := _capture_events(db, task, reader, name):
            yield name, events
    folder, prefix = {
        "results": ("best", "results/best/"),
        "history": ("generated", "history/generated/"),
        "logs": ("logs", "logs/files/"),
    }[group]
    paths = ((path, prefix + path.relative_to(run / folder).as_posix()) for path in reader.files(run / folder, prefix))
    extra = []
    if group == "history":
        extra = [
            (run / "state/evolution_state.json", "history/state/evolution_state.json"),
            (reader.workspace / ".final_state.json", "history/final_state.json"),
        ]
    for path, name in chain(extra, paths):
        try:
            kind, _ = _location(name)
            if (raw := reader.read(path)) is not None:
                yield name, _artifact(kind, raw, native=True, on_omission=reader.skip)[0]
        except ValueError:
            reader.skip()


def capture_history(
    db: Session,
    task: models.Task,
    destination: Path,
    *,
    results: bool,
    history: bool,
    logs: bool,
    limit: int,
    check: Callable[[], None] | None = None,
    progress: Callable[[int], None] | None = None,
) -> list[str]:
    """Write selected version evidence into a caller-owned temporary directory.

    Args:
        db: Session containing the authorized version and project.
        task: Exact version, independent of the family's active selection.
        destination: Empty private evidence directory.
        results: Include best snapshots, Pareto members and saved reports.
        history: Include generated artifacts, evolution events and state.
        logs: Opt into raw diagnostics and offline Git metadata.
        limit: Remaining expanded byte allowance for this version.
        check: Raise if the export has been cancelled.
        progress: Report the percentage of selected groups and verification completed.

    Returns:
        Stable omission codes for unavailable or partially exported groups.

    Raises:
        ValueError: For invalid ownership paths, unsafe staging or exceeded limits.
    """
    _root(destination, empty=True)
    home = settings.project_home_path
    reader = _Reader(home, check_cancelled=check)
    with db.no_autoflush:
        project = db.get(models.Project, task.project_id)
        if not project:
            raise ValueError("Missing project owner")
        reader.workspace = home / f"code_user-{project.user_id}" / str(task.id)
        count = 0
        options = {"results": results, "history": history, "logs": logs, "git": logs}
        groups = [name for name, enabled in options.items() if enabled]
        for index, group in enumerate(groups, 1):
            reader.check()
            reader.group = group
            before = count
            if task.status in {models.TaskStatus.COMPLETED, models.TaskStatus.FAILED}:
                for name, body in _capture_group(db, task, reader):
                    reader.check()
                    limit -= len(body)
                    count += 1
                    if limit < 0 or count > settings.EVOLUTION_ARCHIVE_MAX_FILES or len(body) > _MAX_FILE:
                        raise ValueError("History export limit exceeded")
                    _write(destination, name, body)
            reader.check()
            if before == count:
                reader.warnings.discard(f"partial_{group}")
                reader.warnings.add(f"missing_{group}")
            if progress:
                progress(index * 100 // (len(groups) + 1))
    if count:
        # Cross-file ancestry and aggregate import limits cannot be checked on
        # individual records. Validate the staged bytes before publishing them.
        _inspect(_Reader(destination, strict=True, deadline=reader.deadline, check_cancelled=check))
    if progress:
        progress(100)
    return sorted(reader.warnings)


def _measured(state: dict) -> bool:
    """Exclude empty progress from both worker state and persisted summary events."""
    return bool(
        state.get("state") in {"completed", "failed"}
        or state.get("total_evaluations")
        or state.get("metrics_history")
        or state.get("global_best_score") is not None
    )


@dataclass
class _Plan:
    """Hold a bounded import plan without buffering the whole workspace."""

    artifacts: list[tuple[Path, str, bytes]] = field(default_factory=list)
    reports: dict = field(default_factory=dict)
    events: list[bytes] = field(default_factory=list)
    # A measured ID is final. For placeholders retain the slot that a later
    # snapshot can fill without disturbing SQL order or its original timestamp.
    generated: dict[str, int | None] = field(default_factory=dict)
    migrations: set[tuple[str, str]] = field(default_factory=set)
    ancestry: dict[str, set[str]] = field(default_factory=dict)
    edge_count: int = 0
    meaningful: bool = False
    event_bytes: int = 0

    def _parents(self, key: str, parents: list[str]) -> None:
        """Bound ancestry independently of missing parents from partial captures."""
        self.edge_count += len(parents)
        if self.edge_count > 100_000:
            raise ValueError("Excessive history ancestry")
        self.ancestry.setdefault(key, set()).update(parents)

    def add(self, item: dict, *, supplement: bool = False) -> None:
        """Keep measured SQL rows and fill missing measurements from lower-priority sources."""
        slot = None
        if item["type"] == "generated":
            key = item["data"]["id"]
            if key in self.generated:
                if not supplement:
                    raise ValueError("Repeated generated event")
                slot = self.generated[key]
                if slot is None or not _scored(item["data"]):
                    return
                _fill_placeholder(records.decode(self.events[slot]), item)
            if _scored(item["data"]):
                self.generated[key] = None
                self._parents(key, item["data"].get("parent_ids", []))
            else:
                self.generated[key] = len(self.events)
        elif item["type"] == "migration":
            fresh = []
            for migrant in item["migrants"]:
                edge = (migrant["id"], migrant["source_id"])
                if edge not in self.migrations:
                    self.migrations.add(edge)
                    self._parents(migrant["id"], [migrant["source_id"]])
                    fresh.append(migrant)
            if not fresh:
                return
            item["migrants"] = fresh
        if item["type"] in {"summary", "final_state"}:
            self.meaningful |= _measured(item["data"])
        elif item["type"] in records.HISTORY_EVENTS:
            self.meaningful = True
        data = records.encode(item)
        self.event_bytes += len(data) - (len(self.events[slot]) if slot is not None else 0)
        if (
            (slot is None and len(self.events) >= _MAX_EVENTS)
            or self.event_bytes > 3 * _MAX_FILE
            or len(data) > _MAX_EVENT
        ):
            raise ValueError("History event limit exceeded")
        if slot is None:
            self.events.append(data)
        else:
            self.events[slot] = data

    def check_ancestry(self) -> None:
        """Validate only the chosen parents after all placeholders have been reconciled."""
        for key, slot in self.generated.items():
            if slot is not None:
                self._parents(key, records.decode(self.events[slot])["data"].get("parent_ids", []))
        TopologicalSorter(self.ancestry).prepare()
        self.ancestry.clear()

    def needs_score(self, key: str) -> bool:
        """Return whether a snapshot could add a node or complete its evaluation."""
        return key not in self.generated or self.generated[key] is not None

    def snapshot(self, data: dict, name: str) -> None:
        """Index measured file-only candidates for the native log and comparison APIs."""
        if not self.needs_score(data["id"]):
            return
        item = {"type": "generated", "data": records.candidate(data, event=True)}
        if name.startswith("history/generated/"):
            item["file_name"] = Path(name).name
        else:
            item["file_name"] = f"gen_{data.get('generation') or 0}_{data['id']}.json"
        stamp = data.get("updated_at", data.get("created_at"))
        if stamp is not None and 0 <= stamp < 253402300799:
            item["timestamp"] = datetime.fromtimestamp(stamp, UTC).isoformat()
        self.add(item, supplement=True)

    def document(self, name: str, raw: bytes) -> None:
        """Use an earlier planner document only when no precise measurement survived."""
        key = records.document_id(name)
        if key and self.needs_score(key):
            data = records.document_node(name, raw.decode("utf-8"))
            if data:
                self.snapshot(data, f"history/generated/{name}")


def _inspect(reader: _Reader) -> _Plan:
    """Check the entire inventory before any staged files or ORM mutations."""
    _root(reader.root)
    files = list(reader.files(reader.root))
    # Prefer SQL events, generated JSON and best summaries over the rounded
    # numbers in the planner's human-readable copy.
    files.sort(
        key=lambda path: (path.name != "events.jsonl", path.suffix == ".md", path.relative_to(reader.root).as_posix())
    )
    plan = _Plan()
    for path in files:
        name = path.relative_to(reader.root).as_posix()
        kind, target = _location(name)
        raw = reader.read(path)
        if raw is None:
            raise ValueError("Missing history evidence")
        if kind == "events":
            for item in _stream(raw, _EVENTS[name]):
                reader.check()
                plan.add(item)
            continue
        _, data = _artifact(kind, raw, native=False)
        if target:
            plan.artifacts.append((path, target, hashlib.sha256(raw).digest()))
        if kind == "reports":
            plan.reports = data
            plan.meaningful = True
        elif kind in {"generated", "best"}:
            plan.snapshot(data, name)
        elif kind == "state":
            plan.meaningful |= _measured(data)
        elif kind == "document" and name.startswith("history/generated/"):
            plan.document(path.name, raw)
        elif kind in {"code", "summary"} and raw.strip():
            plan.meaningful = True
    plan.check_ancestry()
    reader.check()
    return plan


def _legacy_event(kind: str, payload: dict, timestamp: datetime) -> dict:
    """Project old flat candidates and ordinary event envelopes into the same chart format."""
    if kind == "generated" and "data" not in payload:
        payload = {"data": payload, "file_name": payload.get("file_name")}
    return records.event({**payload, "type": kind, "timestamp": timestamp.isoformat()}, on_omission=lambda: None)


def legacy_graph_row(row: models.TaskLog) -> models.TaskLog:
    """Wrap an earlier flat candidate without modifying the persisted record."""
    if row.type != "generated" or not isinstance(row.data, dict) or "data" in row.data:
        return row
    try:
        event = _legacy_event(row.type, row.data, row.timestamp or row.created_time)
    except ValueError:
        return row
    return row.model_copy(update={"data": {"data": event["data"], "file_name": event["file_name"]}})


def legacy_graph_rows(db: Session, task: models.Task, rows: list[models.TaskLog] | None = None) -> list[models.TaskLog]:
    """Read missing graph rows from an authorized, previously imported snapshot.

    Only that task's own planner documents are considered. Existing placeholders
    in the caller's page are replaced with detached copies, preserving cursor
    IDs. No changes are made to the session or workspace.
    """
    origin = task.archive_origin or {}
    if (
        not origin.get("has_evidence")
        or origin.get("graph_indexed")
        or task.status not in {models.TaskStatus.COMPLETED, models.TaskStatus.FAILED}
    ):
        return []
    project = db.get(models.Project, task.project_id)
    if not project:
        return []
    home = settings.project_home_path
    directory = home / f"code_user-{project.user_id}" / str(task.id) / _RUN / "generated"
    reader = _Reader(home, remaining=3 * _MAX_FILE, deadline=time.monotonic() + 5)
    try:
        paths = [
            p
            for p in reader.files(directory, "history/generated/")
            if records.document_id(p.name) or p.suffix == ".json"
        ]
        if not paths:
            return []
        plan = _Plan()
        query = (
            select(models.TaskLog.type, models.TaskLog.data, models.TaskLog.timestamp, models.TaskLog.id)
            .where(models.TaskLog.task_id == task.id, models.TaskLog.type.in_(_GRAPH_EVENTS))
            .order_by(
                func.coalesce(models.TaskLog.timestamp, models.TaskLog.created_time).desc(), models.TaskLog.id.desc()
            )
            .limit(_MAX_EVENTS + 1)
            .execution_options(yield_per=32)
        )
        originals = {}
        for kind, payload, timestamp, row_id in db.exec(query):
            reader.check()
            if not isinstance(payload, dict) or _raw_companion({**payload, "type": kind}):
                continue
            item = _legacy_event(kind, payload, timestamp or task.version_time)
            if kind == "generated":
                originals.setdefault(item["data"]["id"], row_id)
            plan.add(item, supplement=True)
        before = len(plan.events)
        placeholders = {originals[k]: slot for k, slot in plan.generated.items() if slot is not None}
        for path in sorted(paths, key=lambda p: p.suffix == ".md"):
            key = records.document_id(path.with_suffix(".md").name)
            if key and not plan.needs_score(key):
                continue
            if path.suffix == ".json":
                try:
                    if records.generated_kind(path.name) == "generated" and (raw := reader.read(path)):
                        data = records.candidate(records.decode(raw, native=True), event=True, on_omission=reader.skip)
                        plan.snapshot(data, f"history/generated/{path.name}")
                except ValueError:
                    continue
            elif raw := reader.read(path):
                plan.document(path.name, raw)
        plan.check_ancestry()
        reader.check()
    except (OSError, ValueError):
        # Stale or damaged supplementary files must not hide typed SQL rows.
        return []
    if rows and placeholders:
        for index, row in enumerate(rows):
            if row.id in placeholders:
                item = records.decode(plan.events[placeholders[row.id]])
                if _scored(item["data"]):
                    rows[index] = row.model_copy(
                        update={"data": {"file_name": item["file_name"], "data": item["data"]}}
                    )
    result = []
    for line in plan.events[before:]:
        item = records.decode(line)
        result.append(
            models.TaskLog(
                id=uuid.uuid5(task.id, item["data"]["id"]),
                task_id=task.id,
                timestamp=task.version_time,
                type="generated",
                data={"file_name": item["file_name"], "data": item["data"]},
            )
        )
    return result


def validate_history(source: Path) -> None:
    """Inspect one version's isolated evidence directory without writes.

    Args:
        source: Extracted, checksummed evidence root with no project descriptors.

    Raises:
        ValueError: If a file, path, record or resource requirement is unsupported.
    """
    _inspect(_Reader(source, strict=True))


def restore_history(db: Session, task: models.Task, source: Path, workspace: Path) -> bool:
    """Stage passive evidence and add fresh historical rows to the caller's transaction.

    Args:
        db: Caller-owned import session. No commit or rollback is performed.
        task: Newly flushed version with its destination identity.
        source: Isolated checksummed evidence directory.
        workspace: New private staging directory for this version's run.

    Returns:
        Whether the version has historical results beyond raw diagnostics and Git.

    Raises:
        ValueError: If the directory, history or staging location is unsafe.
    """
    reader = _Reader(source, strict=True)
    plan = _inspect(reader)
    _root(workspace, empty=True)
    # Re-open pinned files and compare with the exact bytes validated above.
    reader.remaining = settings.EVOLUTION_ARCHIVE_MAX_MB * 1024**2
    for path, target, digest in plan.artifacts:
        body = reader.read(path)
        if body is None or hashlib.sha256(body).digest() != digest:
            raise ValueError("History changed during import")
        _write(workspace, target, body)
    # The log API orders ties by ID. Keep the archive's order within a fresh
    # per-import UUID namespace, without adjusting the recorded timestamps.
    prefix = uuid.uuid4().int & ~0xFFFF
    for ordinal, line in enumerate(plan.events):
        reader.check()
        item = records.decode(line)
        db.add(
            models.TaskLog(
                id=uuid.UUID(int=prefix | ordinal),
                task_id=task.id,
                type=item["type"],
                level=item.get("level"),
                message=item.get("message"),
                timestamp=datetime.fromisoformat(item["timestamp"]) if "timestamp" in item else task.version_time,
                data={key: value for key, value in item.items() if key not in PROMOTED_KEYS} or None,
            )
        )
    if plan.reports:
        task.reports = plan.reports
    return plan.meaningful
