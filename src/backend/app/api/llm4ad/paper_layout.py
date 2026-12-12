"""Authenticated asynchronous final-stage AI layout and exact-build confirmation."""

import uuid
from types import SimpleNamespace

from fastapi import APIRouter, Header, HTTPException, Query, Request

from app.api.deps import CurrentUser, SessionDep, TokenDep
from app.api.llm4ad.sse_utils import sse_response
from app.schemas.paper_layout import LayoutConfirmation, LayoutJob, LayoutJobCreate
from app.services import paper_layout, paper_service

router = APIRouter(prefix="/papers", tags=["papers"])


@router.post("/source-versions/{source_id}/layout-jobs", response_model=LayoutJob, status_code=202)
async def create_layout_job(
    source_id: uuid.UUID,
    body: LayoutJobCreate,
    db: SessionDep,
    current_user: CurrentUser,
    access_token: TokenDep,
    request: Request,
):
    """Retain explicit compiler compatibility; adaptation belongs to native chat."""
    if body.adaptation == "model":
        paper_service._owned_source_version(db, current_user.id, source_id)
        raise HTTPException(
            status_code=409,
            detail={
                "code": "USE_NATIVE_FINALIZATION",
                "message": "Ask the existing assistant to finalize and typeset the manuscript",
                "retryable": False,
            },
        )
    return await paper_layout.create_job(
        db,
        current_user,
        source_id,
        body,
        language=request.headers.get("accept-language", ""),
        access_token=access_token,
    )


@router.get("/source-versions/{source_id}/layout-job", response_model=LayoutJob | None)
async def get_latest_layout_job(
    source_id: uuid.UUID,
    db: SessionDep,
    current_user: CurrentUser,
    entry_paths: list[str] | None = Query(default=None),
):
    """Recover an existing final-stage task without starting another model request."""
    return await paper_layout.latest_job(db, current_user, source_id, entry_paths)


@router.get("/layout-jobs/{job_id}", response_model=LayoutJob)
async def get_layout_job(job_id: uuid.UUID, db: SessionDep, current_user: CurrentUser):
    """Read an owned task and actual persisted progress."""
    return await paper_layout.read_job(db, current_user, job_id)


@router.post("/layout-jobs/{job_id}/cancel", response_model=LayoutJob)
async def cancel_layout_job(job_id: uuid.UUID, db: SessionDep, current_user: CurrentUser):
    """Stop this exact layout task; research conversation state is untouched."""
    return await paper_layout.cancel_job(db, current_user, job_id)


@router.post("/layout-jobs/{job_id}/confirm", response_model=LayoutJob)
async def confirm_layout_job(
    job_id: uuid.UUID, body: LayoutConfirmation, db: SessionDep, current_user: CurrentUser
):
    """Confirm the exact checked current artifact after user preview."""
    return await paper_layout.confirm_job(db, current_user, job_id, body)


@router.get("/layout-jobs/{job_id}/events")
async def layout_events(
    job_id: uuid.UUID,
    db: SessionDep,
    current_user: CurrentUser,
    last_event_id: int = Header(default=0, ge=0),
    after: int = Query(default=0, ge=0),
):
    """Stream replayable snapshots; opening or reconnecting never starts work."""
    await paper_layout.read_job(db, current_user, job_id)
    owner = SimpleNamespace(id=current_user.id)
    db.rollback()
    return sse_response(paper_layout.job_events(None, owner, job_id, max(last_event_id, after)))
