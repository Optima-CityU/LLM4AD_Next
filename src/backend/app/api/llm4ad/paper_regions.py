"""Author-facing regional editing routes; candidate publication stays internal."""

import uuid

from fastapi import APIRouter
from fastapi.responses import PlainTextResponse

from app.api.deps import CurrentUser, SessionDep
from app.schemas import paper_regions as schemas
from app.services import paper_annotation_batches, paper_rebuttal_flow, paper_regions

router = APIRouter(prefix="/papers/workspaces/{workspace_id}", tags=["paper-regions"])


@router.post("/annotation-batches", response_model=schemas.PaperAnnotationBatch)
def create_annotation_batch(
    workspace_id: uuid.UUID,
    request: schemas.PaperAnnotationBatchCreate,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Queue one owned batch in the existing native conversation."""
    return paper_annotation_batches.create_batch(db, current_user, workspace_id, request)


@router.post("/annotation-batches/{batch_id}/dispatch", response_model=schemas.PaperAnnotationBatch)
def dispatch_annotation_batch(
    workspace_id: uuid.UUID, batch_id: uuid.UUID, db: SessionDep, current_user: CurrentUser
):
    """Acknowledge actual native acceptance of a batch once."""
    return paper_annotation_batches.dispatch_batch(db, current_user, workspace_id, batch_id)


@router.post("/annotation-batches/{batch_id}/apply", response_model=schemas.PaperAnnotationBatch)
def apply_annotation_batch(
    workspace_id: uuid.UUID,
    batch_id: uuid.UUID,
    request: schemas.PaperAnnotationApply,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Apply the explicitly chosen changes as one revision."""
    return paper_annotation_batches.apply_batch(db, current_user, workspace_id, batch_id, request)


@router.post("/annotation-batches/{batch_id}/reject", response_model=schemas.PaperAnnotationBatch)
def reject_annotation_batch(
    workspace_id: uuid.UUID, batch_id: uuid.UUID, db: SessionDep, current_user: CurrentUser
):
    """Keep source unchanged while retaining the batch history."""
    return paper_annotation_batches.reject_batch(db, current_user, workspace_id, batch_id)


@router.get("/regions", response_model=schemas.PaperRegionSnapshot)
def get_regions(workspace_id: uuid.UUID, db: SessionDep, current_user: CurrentUser):
    """Return canonical regions and durable requests for the owned workspace."""
    return paper_regions.get_snapshot(db, current_user, workspace_id)


@router.patch("/paper-metadata", response_model=schemas.PaperMetadata)
def patch_paper_metadata(
    workspace_id: uuid.UUID,
    request: schemas.PaperMetadataPatch,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Correct the owned manuscript facts against the active source and metadata revision."""
    return paper_rebuttal_flow.patch_paper_metadata(db, current_user, workspace_id, request)


@router.post("/reply-checks", response_model=schemas.PaperRegionSnapshot)
def set_reply_check(
    workspace_id: uuid.UUID,
    request: schemas.PaperReplyCheck,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Confirm or revoke an author's check of the current saved response."""
    return paper_rebuttal_flow.set_reply_check(db, current_user, workspace_id, request)


@router.patch("/regions/{region_id:path}", response_model=schemas.PaperRegion)
def patch_region(
    workspace_id: uuid.UUID,
    region_id: str,
    request: schemas.PaperRegionPatch,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Save a direct author edit against its exact base revision."""
    return paper_regions.patch_region(db, current_user, workspace_id, region_id, request)


@router.post("/regions/{region_id:path}/requests", response_model=schemas.PaperRegionRequest)
def create_request(
    workspace_id: uuid.UUID,
    region_id: str,
    request: schemas.PaperRegionRequestCreate,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Queue an idempotent instruction for the existing native Agent Bridge conversation."""
    return paper_regions.create_request(db, current_user, workspace_id, region_id, request)


@router.post("/region-requests/{request_id}/dispatch", response_model=schemas.PaperRegionRequest)
def dispatch_request(
    workspace_id: uuid.UUID, request_id: uuid.UUID, db: SessionDep, current_user: CurrentUser
):
    """Record acceptance by the embedded conversation without dispatching twice."""
    return paper_regions.dispatch_request(db, current_user, workspace_id, request_id)


@router.post("/region-requests/{request_id}/apply", response_model=schemas.PaperRegionRequest)
def apply_request(
    workspace_id: uuid.UUID,
    request_id: uuid.UUID,
    request: schemas.PaperRegionApply,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Apply only the author's explicitly approved current regional diff."""
    return paper_regions.apply_request(db, current_user, workspace_id, request_id, request)


@router.post("/region-requests/{request_id}/reject", response_model=schemas.PaperRegionRequest)
def reject_request(
    workspace_id: uuid.UUID, request_id: uuid.UUID, db: SessionDep, current_user: CurrentUser
):
    """Keep the target unchanged while retaining the rejected request history."""
    return paper_regions.reject_request(db, current_user, workspace_id, request_id)


@router.get("/region-review-sources/{review_id}/{version}", response_class=PlainTextResponse)
def get_review_source(
    workspace_id: uuid.UUID,
    review_id: uuid.UUID,
    version: str,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Serve an owned immutable original for a clickable evidence reference."""
    return PlainTextResponse(
        paper_regions.get_review_source(db, current_user, workspace_id, review_id, version),
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.post("/rebuttal-regeneration", response_model=schemas.PaperRegenerationResult)
def regenerate_rebuttal(
    workspace_id: uuid.UUID,
    request: schemas.PaperRegenerationRequest,
    db: SessionDep,
    current_user: CurrentUser,
):
    """Preview with a null revision or retire exactly the confirmed manuscript outputs."""
    from app.services.paper_regeneration import regenerate

    return regenerate(db, current_user, workspace_id, request)
