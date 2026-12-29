"""Dispatch the five AutoDesign-only analysis tools after runtime authentication."""

from __future__ import annotations

import threading
import uuid

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, ValidationError

from app.schemas.autodesign import AutoDesignRuntimeRequest
from app.services import autodesign_service as design

from . import jobs, queries


class _Compare(BaseModel):
    model_config = ConfigDict(extra="forbid")
    comparison_task_id: uuid.UUID


def operate(db, user, request: AutoDesignRuntimeRequest, cancelled: threading.Event | None = None) -> dict:
    """Read scoped task data or dispatch one offline calculation.

    Args:
        db: Request session.
        user: Authenticated runtime owner.
        request: Workspace, task and typed operation.
        cancelled: Signal raised on a cancelled or disconnected analysis.

    Returns:
        Bounded tool response with coverage and evidence.
    """
    workspace_id, task_id = request.workspace_id, request.task_id
    args = request.arguments
    try:
        if request.operation == "run_analysis_script":
            return jobs.run(db, user, workspace_id, task_id, jobs.ScriptRequest.model_validate(args), cancelled)
        if request.operation == "get_analysis_output":
            return jobs.output(db, user, workspace_id, task_id, jobs.OutputRequest.model_validate(args))
        if request.operation == "compare_experiments":
            other = _Compare.model_validate(args).comparison_task_id
            session, _ = design._owned(db, user, workspace_id)
            left = design._scoped_task(db, user, session, task_id)
            right = design._scoped_task(db, user, session, other)
            if left.id == right.id or (left.group_id or left.id) != (right.group_id or right.id):
                raise HTTPException(422, "Select two distinct versions of one experiment")
            return queries.compare(
                queries.dataset(db, user, workspace_id, left.id),
                queries.dataset(db, user, workspace_id, right.id),
            )
        if request.operation == "get_experiment_summary" and not args:
            return queries.summary(queries.dataset(db, user, workspace_id, task_id, verify_basis=False))
        if request.operation == "query_experiment":
            data = queries.dataset(db, user, workspace_id, task_id, verify_basis=False)
            return queries.query(data, **args)
    except (ValidationError, ValueError, TypeError) as exc:
        raise HTTPException(422, "Invalid analysis arguments. Check task, script, file selections and limits.") from exc
    raise HTTPException(422, "Unsupported analysis operation")
