"""Revision-bound artifacts for one AutoDesign assistant and its experiments."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import tempfile
import uuid
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, ValidationError
from sqlalchemy.exc import SQLAlchemyError

from app import models
from app.services import autodesign_service as design

logger = logging.getLogger(__name__)
_Key = Annotated[str, StringConstraints(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$")]
_Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
_Path = Annotated[str, StringConstraints(min_length=1, max_length=512)]
_LIMIT = 512 * 1024


class _Record(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True, allow_inf_nan=False)


class _Brief(_Record):
    objective: _Text
    inputs: str = Field(default="", max_length=4000)
    outputs: str = Field(default="", max_length=4000)
    constraints: str = Field(default="", max_length=4000)
    metrics: str = Field(default="", max_length=4000)
    method: str = Field(default="", max_length=4000)


class _Item(_Record):
    id: _Key
    title: _Text = Field(max_length=160)


class _Module(_Item):
    description: _Text
    paths: list[_Path] = Field(default_factory=list, max_length=20)
    depends_on: list[_Key] = Field(default_factory=list, max_length=64)


class _Reference(_Record):
    area: Literal["run", "input"]
    path: _Path
    start_line: int | None = Field(default=None, ge=1)
    end_line: int | None = Field(default=None, ge=1)
    field: _Path | None = None
    revision: str | None = Field(default=None, max_length=128)
    candidate_id: _Path | None = None


class _Finding(_Item):
    detail: _Text
    evidence: list[_Reference] = Field(min_length=1, max_length=6)


class _Suggestion(_Item):
    detail: _Text
    paths: list[_Path] = Field(default_factory=list, max_length=12)
    config_patch: dict[str, Any] = Field(default_factory=dict)


class _Studio(_Record):
    design_brief: _Brief | None = None
    design_graph: list[_Module] = Field(default_factory=list, max_length=64)
    analysis_findings: list[_Finding] = Field(default_factory=list, max_length=40)
    selected_changes: list[_Suggestion] = Field(default_factory=list, max_length=20)
    optimization_plan: list[_Suggestion] = Field(default_factory=list, max_length=20)


class _Choice(_Record):
    seed: Literal["input", "best"]
    ids: list[_Key] = Field(min_length=1, max_length=20)
    base_revision: str


def _directory(workspace, *, create: bool = False) -> Path:
    """Keep assistant metadata outside the editable and verified project."""
    root = design._source_root(workspace).parent
    for folder in (".research", "autodesign"):
        root = root / folder
        if root.is_symlink():
            raise HTTPException(409, "Unsafe workspace directory")
        if create:
            root.mkdir(exist_ok=True, parents=True)
    return root


def _read(workspace) -> _Studio:
    path = _directory(workspace) / "publications.json"
    if path.is_symlink():
        raise HTTPException(409, "Unsafe workspace file")
    if not path.exists():
        return _Studio()
    if not path.is_file() or path.stat().st_size > _LIMIT:
        raise HTTPException(409, "Invalid AutoDesign record")
    try:
        return _Studio.model_validate_json(path.read_bytes())
    except ValidationError:
        raise HTTPException(409, "Invalid AutoDesign record") from None


def _version(studio: _Studio) -> str:
    return hashlib.sha256(studio.model_dump_json().encode()).hexdigest()


def _save(workspace, studio: _Studio) -> None:
    directory = _directory(workspace, create=True)
    data = studio.model_dump_json().encode()
    if len(data) > _LIMIT:
        raise HTTPException(422, "AutoDesign records exceed the workspace limit")
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as output:
        temp = Path(output.name)
        output.write(data)
    try:
        os.replace(temp, directory / "publications.json")
    finally:
        temp.unlink(missing_ok=True)


def current(workspace) -> tuple[dict, str]:
    """Return only reviewed fields for this workspace's own selected version."""
    studio = _read(workspace)
    data = studio.model_dump(exclude_none=True)
    return design._redact(data), _version(studio)


def journal(db, user, workspace_id, kind, *, task_id=None, project=None, **details) -> None:
    """Record a committed change without ever replaying it on an audit I/O failure."""
    from app.services.autodesign_journal import record_event

    try:
        record_event(db, user, workspace_id, kind, task_id=task_id, project=project, details=details)
    except Exception as exc:  # noqa: BLE001
        logger.warning("AutoDesign snapshot unavailable for %s (%s)", kind, type(exc).__name__)


def _validate_ids(items) -> None:
    if not items or len({item.id for item in items}) != len(items):
        raise HTTPException(422, "Provide nonempty items with unique stable IDs")


def _path(value: str) -> str:
    name = design._relative(value).as_posix()
    if not design._visible(name):
        raise HTTPException(422, "Path is not a visible artifact")
    return name


def _modules(workspace, content) -> list[_Module]:
    nodes = TypeAdapter(Annotated[list[_Module], Field(max_length=64)]).validate_python(content)
    _validate_ids(nodes)
    ids = {item.id for item in nodes}
    root = design._source_root(workspace) / "draft"
    for item in nodes:
        if (
            len(set(item.depends_on)) != len(item.depends_on)
            or not ids.issuperset(item.depends_on)
            or item.id in item.depends_on
        ):
            raise HTTPException(422, "Each dependency must refer to another module")
        item.paths = [_path(path) for path in item.paths]
        for path in item.paths:
            if root.is_symlink() or not design._inside(root, path).is_file():
                raise HTTPException(422, "Module links must reference existing draft files")
    return nodes


def _merge_patch(target: dict, supplied: dict) -> None:
    """Combine explicit compatible changes, refusing ambiguous or credential edits."""
    for key, value in supplied.items():
        if not key or key.startswith("_") or "." in key or key.lower() in design._SECRET_KEYS:
            raise HTTPException(422, "Unsupported optimization parameter")
        if key in target and target[key] != value and not (isinstance(target[key], dict) and isinstance(value, dict)):
            raise HTTPException(409, "Selected suggestions disagree on a parameter")
        if isinstance(value, dict):
            _merge_patch(target.setdefault(key, {}), value)
        else:
            target[key] = value


def _apply(db, user, workspace, task, studio, args):
    choice = _Choice.model_validate(args)
    if task is None or task.status == models.TaskStatus.UNINITIALIZED or _version(studio) != choice.base_revision:
        raise HTTPException(409, "Reload the optimization plan for the selected experiment")
    chosen = [item for item in studio.optimization_plan if item.id in choice.ids]
    if len(chosen) != len(choice.ids):
        raise HTTPException(409, "The selected optimization items have changed")
    patch = {}
    for item in chosen:
        _merge_patch(patch, item.config_patch)
    result = design.create_child(db, user, workspace.id, task.id, config_patch=patch, seed=choice.seed)
    # The child is already committed. A missing handoff must never trigger a second copy.
    try:
        child_session = design.resolve_task_session(db, user, uuid.UUID(result["task_id"]))
        session, child_workspace = design._owned(db, user, child_session.id)
        db.refresh(session, with_for_update=True)
        child_studio = _read(child_workspace)
        child_studio.selected_changes = chosen
        _save(child_workspace, child_studio)
        db.commit()
    except (HTTPException, OSError, SQLAlchemyError) as exc:
        db.rollback()
        logger.warning("Child handoff unavailable (%s)", type(exc).__name__)
        result["handoff_unavailable"] = True
    return result


def operate(db, user, workspace_id, request) -> dict:
    """Persist validated publications or apply an explicitly selected plan to a new child."""
    session, workspace = design._owned(db, user, workspace_id)
    db.refresh(session, with_for_update=True)
    if request.task_id != session.task_id:
        raise HTTPException(409, "Use the bound task version for this publication")
    task = design._scoped_task(db, user, session) if session.task_id else None
    design.ensure_session_editable(db, user, workspace_id, task)
    studio = _read(workspace)
    args = request.arguments
    if request.operation == "optimize":
        return _apply(db, user, workspace, task, studio, args)
    if set(args) != {"kind", "content", "base_revision"}:
        raise HTTPException(422, "Provide kind, content and base_revision from get_task_context")
    if args["base_revision"] != _version(studio):
        raise HTTPException(409, "The workspace changed. Read task context again")
    kind = args["kind"]
    if len(json.dumps(args, allow_nan=False).encode()) > _LIMIT:
        raise HTTPException(422, "Publication is too large")
    content = design._redact(args["content"])
    if kind == "design_brief":
        studio.design_brief = _Brief.model_validate(content)
    elif kind == "design_graph":
        studio.design_graph = _modules(workspace, content)
    elif task is None or task.status == models.TaskStatus.UNINITIALIZED:
        raise HTTPException(409, "A measured task is required for analysis")
    elif kind == "analysis_finding":
        from app.services.autodesign_results import verified_evidence

        item = _Finding.model_validate(content)
        for index, ref in enumerate(item.evidence):
            match = verified_evidence(db, user, workspace_id, task.id, ref.model_dump(exclude_none=True))
            item.evidence[index] = _Reference.model_validate(match)
        studio.analysis_findings = [row for row in studio.analysis_findings if row.id != item.id] + [item]
    elif kind == "optimization_plan":
        plan = TypeAdapter(Annotated[list[_Suggestion], Field(max_length=20)]).validate_python(content)
        _validate_ids(plan)
        for proposal in plan:
            proposal.paths = [_path(value) for value in proposal.paths]
            if proposal.config_patch:
                _merge_patch({}, proposal.config_patch)
                design._patch_config(task.input_args or {}, proposal.config_patch)
        studio.optimization_plan = plan
    else:
        raise HTTPException(422, "Unsupported publication type")
    studio = _Studio.model_validate(studio.model_dump())
    _save(workspace, studio)
    db.commit()
    if kind in ("design_brief", "design_graph"):
        title = studio.design_brief.objective if studio.design_brief else workspace.title
        journal(
            db,
            user,
            workspace_id,
            "brief" if kind == "design_brief" else "graph",
            task_id=request.task_id,
            title=title[:160],
            studio_revision=_version(studio),
            summary=(
                ", ".join(node.title for node in studio.design_graph)[:512]
                if kind == "design_graph"
                else studio.design_brief.metrics[:512]
            ),
        )
    return {"kind": kind, "studio_revision": _version(studio)}
