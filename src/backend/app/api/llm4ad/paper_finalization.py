"""Visible author review and tools for the existing native finalization turn."""

import secrets
import uuid

import httpx
from fastapi import APIRouter, HTTPException, Request
from sqlmodel import Session

from app import models
from app.api.deps import CurrentUser, SessionDep
from app.core.db import engine
from app.schemas.paper_finalization import (
    ChapterReviewUpdate,
    FinalizationToolRequest,
    PaperFinalization,
)
from app.services import paper_finalization
from app.services.paper_workspace_runtime import paper_workspace_runtime_token

router = APIRouter(prefix="/papers", tags=["papers"])


@router.get("/workspaces/{workspace_id}/finalization", response_model=PaperFinalization)
def get_finalization(workspace_id: uuid.UUID, db: SessionDep, current_user: CurrentUser):
    """Inspect the saved manuscript workflow without starting or resuming a model."""
    return paper_finalization.get_context(db, current_user, workspace_id)


@router.post("/workspaces/{workspace_id}/finalization/reviews", response_model=PaperFinalization)
def review_finalization_chapter(
    workspace_id: uuid.UUID, body: ChapterReviewUpdate, db: SessionDep, current_user: CurrentUser
):
    """Record an explicit owner acknowledgement of one current saved chapter."""
    return paper_finalization.review_chapter(db, current_user, workspace_id, body)


def _snapshot(workspace_id, session_id, *, approvals=False):
    """Read durable interaction evidence directly from the owning bridge."""
    from app.api.llm4ad.paper_runtime import _runtime_upstream_url

    try:
        with httpx.Client(timeout=10, trust_env=False) as client:
            path = (
                f"internal/finalization/sessions/{session_id}/approval-evidence"
                if approvals
                else f"sessions/{session_id}"
            )
            response = client.get(
                _runtime_upstream_url(workspace_id, path),
                headers={"x-llm4ad-runtime-token": paper_workspace_runtime_token(workspace_id)},
                params={"limit": 100},
            )
            response.raise_for_status()
            return response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(
            status_code=503, detail="The active conversation could not be verified"
        ) from exc


@router.post("/runtime/finalization", include_in_schema=False)
def operate_finalization(body: FinalizationToolRequest, request: Request):
    """Render in the current native conversation and require real user approval."""
    supplied = request.headers.get("x-llm4ad-runtime-token", "")
    if not secrets.compare_digest(supplied, paper_workspace_runtime_token(body.workspace_id)):
        raise HTTPException(status_code=401, detail="Invalid runtime service token")
    with Session(engine) as db:
        workspace = db.get(models.PaperWorkspace, body.workspace_id)
        run = db.get(models.PaperAgentRun, body.run_id)
        if workspace is None or run is None or run.workspace_id != workspace.id:
            raise HTTPException(status_code=404, detail="Research workflow not found")
        profile = run.request_payload or {}
        if (
            workspace.mode != "proposal"
            or not profile.get("auto_workflow")
            or profile.get("native_runtime") != "agent_bridge"
            or not run.session_id
            or run.status == "cancelled"
        ):
            raise HTTPException(
                status_code=409, detail="This native proposal workflow is unavailable"
            )
        user = db.get(models.User, workspace.user_id)
        if user is None:
            raise HTTPException(status_code=404, detail="Research owner not found")
        if body.operation == "context":
            from app.services import paper_service
            from app.services.paper_document import MAX_LAYOUT_ADAPTER_BYTES
            from app.services.paper_final_render import _read_workspace_file

            context = paper_finalization.get_context(db, user, workspace.id).model_dump(mode="json")
            relative = f".research/drafts/typesetting/{context['source_version_id']}/layout.typ"
            context["adapter_path"] = f"/workspace/{relative}"
            try:
                _read_workspace_file(
                    paper_service.paper_workspace_root(user.id, workspace.id),
                    relative,
                    MAX_LAYOUT_ADAPTER_BYTES,
                )
                context["adapter_state"] = "present"
            except FileNotFoundError:
                context["adapter_state"] = "not_created"
            except (OSError, ValueError):
                context["adapter_state"] = "unavailable"
            context["adapter_instructions"] = (
                "adapter_path is this saved source's derived output file, not an installed template. "
                "When adapter_state is not_created, create it directly with the native Write tool; "
                "Write creates parent directories. Read actual selected-template files from "
                "resolved_template.style_paths under /workspace/source. The platform already applies "
                "the document wrapper and title. Write only local presentation rules, for example "
                "#set par(justify: true). Never call render-document or add another cover. "
                "Keep all saved chapters, project state, and bibliography sources read-only. "
                "Then call render_final_document "
                "to compile and check the PDF. The renderer applies resolved_template.parameters.layout_language "
                "(zh or en, null keeps template defaults) to the body after the adapter. Preserve it, "
                "the manuscript language, and the template geometry. Do not translate the manuscript. "
                "Report bibliography warnings and ask the author to review the proof. "
                "On missing_glyph, report the affected pages and missing font coverage to the operator. "
                "Do not rewrite source text or retry an unchanged failed build. "
                "A chapter needs explicit author review even if drafting is complete. "
                "All required resources are in this context and /workspace/source."
            )
            return context
        if body.source_version_id is None or not body.expected_source_hash:
            raise HTTPException(status_code=422, detail="The saved source identity is required")
        snapshot = _snapshot(workspace.id, run.session_id, approvals=body.operation == "confirm")
        active = snapshot.get("active_turn") or {}
        if active.get("state") not in {"accepted", "running"}:
            raise HTTPException(
                status_code=409, detail="The owning conversation turn is no longer active"
            )
        if body.operation == "render":
            from app.services.paper_final_render import render_final_document

            return render_final_document(
                db,
                user,
                workspace.id,
                body.source_version_id,
                body.expected_source_hash,
                adapter_path=body.adapter_path,
                layout_plan=body.layout_plan,
            )
        if not body.build_id or not paper_finalization.approval_matches(
            snapshot,
            body.source_version_id,
            body.expected_source_hash,
            body.build_id,
            acknowledge_warnings=body.acknowledge_warnings,
        ):
            raise HTTPException(
                status_code=403,
                detail="Approve this exact PDF using the conversation confirmation card",
            )
        return paper_finalization.confirm_build(
            db,
            user,
            workspace.id,
            body.source_version_id,
            body.expected_source_hash,
            body.build_id,
            acknowledge_warnings=body.acknowledge_warnings,
        ).model_dump(mode="json")
