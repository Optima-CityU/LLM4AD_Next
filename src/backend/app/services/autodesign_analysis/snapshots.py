"""Build bounded, non-executable data snapshots outside the chat workspace."""

from __future__ import annotations

import hashlib
import json
import math
import re
from pathlib import Path
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from app import models
from app.services import autodesign_results as results
from app.services import autodesign_service as design

from . import queries

_MAX_FILE = 16 * 1024**2
_MAX_BYTES = 32 * 1024**2
_PRIVATE = re.compile(
    r"(?i)(?:password|passwd|secret|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key|"
    r"token$|cookie|^providers?$|^base[_-]?url$|^endpoint$|^model_bindings$)"
)
_PRIVATE_TEXT = re.compile(
    r"""(?im)(\b[\w-]{0,48}(?:secret|password|passwd|cookie|credential|token|api[_-]?key|"""
    r"""access[_-]?key|private[_-]?key|authorization)(?:[_-]?(?:key|id|value))?["']?\s*[:=]\s*)[^\n]+"""
)


def _mask(text: str) -> str:
    return _PRIVATE_TEXT.sub(r'\1"[redacted]"', design._redact_text(text))


class Selection(BaseModel):
    """Reference a logical task file, never a host path."""

    model_config = ConfigDict(extra="forbid", strict=True)
    area: Literal["run", "input"] = "run"
    path: str = Field(min_length=1, max_length=512)
    revision: str | None = Field(default=None, pattern="^[a-f0-9]{64}$")


def serialize(value: object) -> bytes:
    """Use a deterministic representation for script inputs and cache identity."""
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()


def _sanitize(value):
    """Mask private bindings and credential-like strings without breaking JSON."""
    if isinstance(value, dict):
        return {
            design._redact_text(key): "[redacted]" if _PRIVATE.search(key) else _sanitize(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_sanitize(item) for item in value]
    if isinstance(value, str):
        return _mask(value)
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def _clean_file(path: str, raw: bytes) -> bytes:
    """Reject binary files and preserve the structure of requested JSON inputs."""
    try:
        value = raw.decode("utf-8-sig")
        if "\x00" in value or "-----BEGIN " in value and "PRIVATE KEY-----" in value:
            raise ValueError
        if path.lower().endswith(".json"):
            return serialize(_sanitize(json.loads(value)))
        if path.lower().endswith(".jsonl"):
            return b"".join(
                serialize(_sanitize(json.loads(line))) + b"\n" for line in value.splitlines() if line.strip()
            )
        return _mask(value).encode()
    except (ValueError, RecursionError, UnicodeError) as exc:
        raise HTTPException(422, "Analysis requires UTF-8 text or well-formed JSON without private keys") from exc


def _write(file: Path, data: bytes) -> None:
    file.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    with file.open("xb") as stream:
        stream.write(data)
    file.chmod(0o644)


def _sources(data: dict) -> list[dict]:
    """Collect the exact origin of structured rows in addition to materialized files."""
    refs = [data.get("best_evidence"), *data.get("logs", [])]
    for key in ("candidates", "history", "islands", "checkpoints"):
        refs.extend(row.get("evidence") for row in data[key])
    return [
        {"task_id": data["task_id"], "area": area, "path": path, "revision": revision}
        for area, path, revision in sorted(
            {
                (ref["area"], ref["path"], ref["revision"])
                for ref in refs
                if ref and ref.get("revision") and ref.get("path") and ref.get("area") in ("input", "run")
            }
        )
    ]


def materialize(db, user, workspace_id, task: models.Task, root: Path, selections: list[Selection]) -> dict:
    """Prepare a single task's projection and selected data for an offline script.

    Args:
        db: Request session.
        user: Owner authorized to access the workspace.
        workspace_id: Active AutoDesign conversation.
        task: Previously authorized member of the same experiment family.
        root: New private destination for this side of the comparison.
        selections: Exact optional text sources.

    Returns:
        Snapshot identity, coverage and verified original file revisions.
    """
    data = queries.dataset(db, user, workspace_id, task.id, verify_basis=False, with_population=True)
    data.pop("studio_revision", None)
    data["config"] = _sanitize(task.input_args or {})
    serialized = serialize(data)
    if len(serialized) > _MAX_BYTES:
        raise HTTPException(413, "Projected measurements exceed the analysis limit")
    root.mkdir(mode=0o755)
    _write(root / "dataset.json", serialized)
    sources = {(s["area"], s["path"]): s for s in _sources(data)}
    requested = list(selections)
    if data["checkpoints"]:
        latest = data["checkpoints"][0]
        requested.append(Selection(path=latest["path"], revision=latest["revision"]))
    files = {}
    inventory = {}
    if any(item.area == "input" for item in requested):
        if not (task.input_data_path or "").startswith(f"tasks/{task.id}/"):
            raise HTTPException(403, "Invalid task input namespace")
        inventory = design._input_inventory(task)
    remaining = _MAX_BYTES - len(serialized)
    for selection in requested:
        area, path = selection.area, selection.path
        if not results._safe_path(path):
            raise HTTPException(403, "File is outside the analysis data contract")
        if area == "run" and task.status == models.TaskStatus.UNINITIALIZED:
            raise HTTPException(409, "This version has no measured run")
        key = (area, path)
        if key not in files:
            limit = min(_MAX_FILE, remaining)
            try:
                raw = (
                    results._read_local(design._run_root(db, task), path, limit)
                    if area == "run"
                    else results._read_input(inventory[path][0], limit)
                )
            except results._STORAGE_ERRORS as exc:
                raise HTTPException(404, "Selected analysis input is unavailable") from exc
            revision = results._sha(raw)
            if key in sources and sources[key]["revision"] != revision:
                raise HTTPException(409, "Source changed while preparing analysis")
            clean = _clean_file(path, raw)
            remaining -= max(len(raw), len(clean))
            if remaining < 0:
                raise HTTPException(413, "Select fewer files for this analysis")
            _write(root / area / path, clean)
            sources[key] = {"task_id": str(task.id), "area": area, "path": path, "revision": revision}
            files[key] = {**sources[key], "size": len(clean), "snapshot_sha256": results._sha(clean)}
        if selection.revision and selection.revision != files[key]["revision"]:
            raise HTTPException(409, "Selected file revision changed. Refresh the analysis.")
    manifest = {
        "task_id": str(task.id),
        "dataset_sha256": hashlib.sha256(serialized).hexdigest(),
        "files": list(files.values()),
        "partial": bool(data["partial"]),
    }
    payload = serialize(manifest)
    _write(root / "manifest.json", payload)
    for directory in (root, *root.rglob("*")):
        if directory.is_dir():
            directory.chmod(0o755)
    # The compact bridge response shows just four sources. Prioritize the actual script inputs.
    preferred = list(files)
    if data["checkpoints"]:
        key = ("run", data["checkpoints"][0]["path"])
        preferred.remove(key)
        preferred.insert(0, key)
    ordered = [sources[key] for key in preferred] + [item for key, item in sources.items() if key not in files]
    return {"revision": results._sha(payload), "partial": manifest["partial"], "sources": ordered}
