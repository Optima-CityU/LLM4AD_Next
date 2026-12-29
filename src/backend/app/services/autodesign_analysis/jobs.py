"""Manage bounded, private AutoDesign script records and disposable data directories."""

from __future__ import annotations

import json
import re
import shutil
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated

from fastapi import HTTPException
from llm4ad.evaluator.records import atomic_json
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app import models
from app.services import autodesign_results as results
from app.services import autodesign_service as design

from . import executor, project_scripts, snapshots, workspace_path
from .llm4ad_analysis import MAX_FILE_BYTES, OUTPUT_NAME

_RUN = re.compile(r"[a-f0-9]{32}")
RunID = Annotated[str, StringConstraints(pattern="^[a-f0-9]{32}$")]
_RETAIN = 20
_REUSE_SECONDS = 1800
_PUBLIC = (
    "id",
    "task_id",
    "comparison_task_id",
    "label",
    "created_at",
    "duration_ms",
    "files",
    "source_count",
    "status",
    "partial",
    "cached",
    "script_path",
    "script_save_failed",
)


class ScriptRequest(BaseModel):
    """Accept inline Python or a previously recorded script from this task."""

    model_config = ConfigDict(extra="forbid")
    script: str | None = Field(None, min_length=1, max_length=32768, strict=True)
    script_id: RunID | None = None
    label: str | None = Field(None, max_length=96, strict=True)
    comparison_task_id: uuid.UUID | None = None
    files: list[snapshots.Selection] = Field(default_factory=list, max_length=64)
    comparison_files: list[snapshots.Selection] = Field(default_factory=list, max_length=64)
    timeout_seconds: int = Field(60, ge=1, le=300, strict=True)
    refresh: bool = Field(False, strict=True)


class OutputRequest(BaseModel):
    """Retrieve a bounded page of past calculations, code or text output."""

    model_config = ConfigDict(extra="forbid")
    script_id: RunID | None = None
    name: str | None = Field(None, max_length=96)
    offset: int = Field(0, ge=0, strict=True)
    include_script: bool = Field(False, strict=True)


def _directory(db, user, workspace_id, task_id):
    session, _ = design._owned(db, user, workspace_id)
    task = design._scoped_task(db, user, session, task_id)
    root = workspace_path(user.id, workspace_id) / str(task.id)
    if root.is_symlink():
        raise HTTPException(403, "Invalid analysis directory")
    return root, task


def _runs(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    directories = [p for p in root.iterdir() if _RUN.fullmatch(p.name) and not p.is_symlink() and p.is_dir()]
    return sorted(directories, key=lambda p: p.name, reverse=True)


def _lookup(root, run_id):
    if not _RUN.fullmatch(run_id):
        raise HTTPException(404, "Analysis not found")
    try:
        raw = results._read_local(root, f"{run_id}/record.json", 2 * 1024**2)
        record = json.loads(raw)
        if record["id"] != run_id or record["task_id"] != root.name:
            raise ValueError
        return record
    except (ValueError, KeyError, TypeError, OSError, HTTPException) as exc:
        raise HTTPException(404, "Analysis not found") from exc


def _visible(db, user, workspace_id, record):
    """A deleted or detached comparison can no longer be used to serve prior outputs."""
    if record["comparison_task_id"]:
        _directory(db, user, workspace_id, uuid.UUID(record["comparison_task_id"]))


def history(db, user, workspace_id, task_id) -> dict:
    """List the most recent author-visible jobs, without their potentially large payloads."""
    root, _ = _directory(db, user, workspace_id, task_id)
    items = []
    for folder in _runs(root)[:_RETAIN]:
        try:
            record = _lookup(root, folder.name)
            _visible(db, user, workspace_id, record)
        except HTTPException:
            continue
        items.append({k: record[k] for k in _PUBLIC if k in record})
    return {"items": items}


def detail(db, user, workspace_id, task_id, run_id: str) -> dict:
    """Return the script, diagnostics and revision references after checking both sides."""
    root, _ = _directory(db, user, workspace_id, task_id)
    record = _lookup(root, run_id)
    _visible(db, user, workspace_id, record)
    return {k: v for k, v in record.items() if not k.startswith("_")}


def artifact(db, user, workspace_id, task_id, run_id: str, name: str) -> bytes:
    """Allow downloads only for the exact bytes recorded by the trusted collector."""
    root, _ = _directory(db, user, workspace_id, task_id)
    record = _lookup(root, run_id)
    _visible(db, user, workspace_id, record)
    return _artifact_bytes(root, record, name)


def _artifact_bytes(root: Path, record: dict, name: str) -> bytes:
    """Verify a stored output before offering a download or reusing the calculation."""
    run_id = record["id"]
    if not OUTPUT_NAME.fullmatch(name) or name not in record["_hashes"]:
        raise HTTPException(404, "Unknown output")
    try:
        data = results._read_local(root, f"{run_id}/files/{name}", MAX_FILE_BYTES)
    except (OSError, ValueError) as exc:
        raise HTTPException(404, "Output unavailable") from exc
    if results._sha(data) != record["_hashes"][name]:
        raise HTTPException(409, "Output has changed")
    return data


def _report(record: dict) -> dict:
    """Bound the bridge payload while leaving the complete source list available in the UI."""
    return {
        **{k: record[k] for k in _PUBLIC if k in record},
        "snapshot_id": record["snapshot_id"],
        "stdout": record["stdout"],
        "stderr": record["stderr"],
        "sources": record["sources"][:4],
        "more_sources": len(record["sources"]) > 4,
    }


def output(db, user, workspace_id, task_id, request: OutputRequest) -> dict:
    """Return one compact result, one page of script or file text, or the available runs."""
    if not request.script_id:
        if request.name or request.include_script:
            raise HTTPException(422, "Choose a script_id")
        items = history(db, user, workspace_id, task_id)["items"]
        return {"items": [{k: item[k] for k in ("id", "status", "label", "created_at")} for item in items]}
    row = detail(db, user, workspace_id, task_id, request.script_id)
    if request.name:
        payload = artifact(db, user, workspace_id, task_id, request.script_id, request.name)
        if request.name.endswith(".png"):
            return {"name": request.name, "size": len(payload), "preview": "Open the chart in the analysis panel"}
        value = design._redact_text(payload.decode("utf-8"))
    elif request.include_script:
        value = row["script"]
    else:
        return _report(row)
    end = request.offset + 8000
    return {
        "id": row["id"],
        "offset": request.offset,
        "content": value[request.offset : end],
        "next_offset": end if end < len(value) else None,
    }


@contextmanager
def _slot(root: Path):
    """Limit simultaneous sandbox work across API workers using exclusive directories."""
    for number in range(2):
        slot = root.parent / f".slot-{number}"
        try:
            if slot.is_dir() and time.time() - slot.stat().st_mtime > 1200:
                slot.rmdir()
            slot.mkdir(mode=0o700)
        except OSError:
            continue
        try:
            yield
        finally:
            # Workspace deletion can remove the slot while the container is stopping.
            with suppress(FileNotFoundError):
                slot.rmdir()
        return
    raise HTTPException(429, "Two analyses are already running in this workspace")


def _persist(root, record, files):
    with tempfile.TemporaryDirectory(prefix=".publish-", dir=root) as temp:
        folder = Path(temp)
        (folder / "files").mkdir()
        for name, content in files.items():
            if not OUTPUT_NAME.fullmatch(name):
                raise HTTPException(422, "Unsafe output name")
            (folder / "files" / name).write_bytes(content)
        (folder / "record.json").write_bytes(snapshots.serialize(record))
        folder.rename(root / record["id"])
    for folder in _runs(root)[_RETAIN:]:
        shutil.rmtree(folder, ignore_errors=True)


def _save_script(db, user, task, data: Path, record: dict) -> None:
    """Keep the private run available even when its project copy cannot be written."""
    if record["status"] != "completed":
        return
    owner = db.get(models.Project, task.project_id).user_id
    if owner != user.id or task.status not in (models.TaskStatus.COMPLETED, models.TaskStatus.FAILED):
        return
    try:
        path = project_scripts.publish(design._run_root(db, task), data / "current", record["script"])
    except (OSError, ValueError):
        record.pop("script_path", None)
        record["script_save_failed"] = True
    else:
        record["script_path"] = path
        record.pop("script_save_failed", None)


def run(db, user, workspace_id, task_id, request: ScriptRequest, cancelled: threading.Event | None = None) -> dict:
    """Execute Python against immutable authorized data and retain a bounded calculation record.

    Args:
        db: Scoped session for current task access.
        user: Authenticated workspace owner.
        workspace_id: Bound AutoDesign conversation.
        task_id: Current or related version.
        request: Inline script or script reuse, inputs and limits.
        cancelled: Disconnection signal monitored by the supervised runner.

    Returns:
        Job metadata, bounded diagnostics and identifiers of available artifacts.
    """
    if bool(request.script) == bool(request.script_id):
        raise HTTPException(422, "Pass either script or script_id")
    root, task = _directory(db, user, workspace_id, task_id)
    design.ensure_session_editable(db, user, workspace_id, task)
    if request.script_id:
        previous = _lookup(root, request.script_id)
        _visible(db, user, workspace_id, previous)
        script = previous["script"]
        defaults = ScriptRequest.model_validate(previous["_inputs"])
        for key in ("files", "comparison_files", "comparison_task_id", "label"):
            if key not in request.model_fields_set:
                setattr(request, key, getattr(defaults, key))
    else:
        script = request.script
    if not script or not script.strip() or "\x00" in script or design._redact_text(script) != script:
        raise HTTPException(422, "Use nonempty Python without credentials")
    if request.comparison_files and not request.comparison_task_id:
        raise HTTPException(422, "Select a comparison task for comparison_files")
    other = None
    if request.comparison_task_id:
        _, other = _directory(db, user, workspace_id, request.comparison_task_id)
        if other.id == task.id or (other.group_id or other.id) != (task.group_id or task.id):
            raise HTTPException(422, "Select another member of this experiment family")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    started = time.monotonic()
    with _slot(root), tempfile.TemporaryDirectory(prefix=".job-", dir=root) as temp:
        data = Path(temp) / "data"
        data.mkdir(mode=0o755)
        data.chmod(0o755)
        parts = [snapshots.materialize(db, user, workspace_id, task, data / "current", request.files)]
        if other:
            parts.append(
                snapshots.materialize(db, user, workspace_id, other, data / "comparison", request.comparison_files)
            )
        snapshot_id = results._sha(snapshots.serialize([item["revision"] for item in parts]))
        selected_id = task.id
        secondary_id = other.id if other else None
        # This operation owns a read-only SQL session. Release its pooled connection before waiting on Docker.
        db.rollback()
        environment = executor.environment_id()
        cache_key = results._sha(snapshots.serialize([snapshot_id, script, environment, request.timeout_seconds]))
        if not request.refresh:
            for previous in _runs(root)[:_RETAIN]:
                try:
                    if time.time() - previous.stat().st_mtime > _REUSE_SECONDS:
                        continue
                    old = _lookup(root, previous.name)
                    if old["_cache"] != cache_key or old["status"] != "completed":
                        continue
                    for item in old["files"]:
                        _artifact_bytes(root, old, item["name"])
                except (HTTPException, OSError, KeyError, TypeError):
                    # Concurrent pruning or an incomplete record is a cache miss.
                    continue
                _, task = _directory(db, user, workspace_id, selected_id)
                _visible(db, user, workspace_id, old)
                before = old.get("script_path"), old.get("script_save_failed")
                _save_script(db, user, task, data, old)
                if before != (old.get("script_path"), old.get("script_save_failed")):
                    # Backfill pre-feature jobs only when the user actually reuses them.
                    with suppress(FileNotFoundError):
                        atomic_json(previous / "record.json", old, owned_root=root)
                return _report({**old, "cached": True})
        if cancelled and cancelled.is_set():
            raise HTTPException(409, "Analysis cancelled")
        result = executor.execute(data, script, request.timeout_seconds, cancelled=cancelled)
        _, task = _directory(db, user, workspace_id, selected_id)
        if secondary_id:
            _directory(db, user, workspace_id, secondary_id)
        files = result["files"]
        sources = [source for part in parts for source in part["sources"]]
        record = {
            "id": f"{time.time_ns():016x}" + uuid.uuid4().hex[:16],
            "task_id": str(selected_id),
            "comparison_task_id": str(secondary_id) if secondary_id else None,
            "label": design._redact_text(request.label or "analysis.py"),
            "created_at": datetime.now(UTC).isoformat(),
            "duration_ms": round((time.monotonic() - started) * 1000),
            "files": [{"name": name, "size": len(content)} for name, content in files.items()],
            "cached": False,
            "partial": any(part["partial"] for part in parts),
            "script": script,
            "snapshot_id": snapshot_id,
            "source_count": len(sources),
            "sources": sources,
            "status": result["status"],
            "exit_code": result["exit_code"],
            "stdout": design._redact_text(result["stdout"])[:4000],
            "stderr": design._redact_text(result["stderr"])[:4000],
            "_hashes": {name: results._sha(content) for name, content in files.items()},
            "_cache": cache_key if environment == executor.environment_id() else None,
            "_inputs": request.model_dump(mode="json", exclude={"script", "script_id"}),
        }
        _save_script(db, user, task, data, record)
        _persist(root, record, files)
        return _report(record)
