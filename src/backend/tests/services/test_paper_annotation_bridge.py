"""Exercise batch JSON envelopes through the real native MCP bridge and regional service."""

from __future__ import annotations

import ast
import importlib.util
import json
import uuid
from pathlib import Path
from typing import Literal

import httpx
import pytest
from pydantic import BaseModel, Field, ValidationError
from sqlmodel import select
from test_paper_regions import regions as regions

from app import models
from app.schemas import paper_regions as schemas
from app.services import paper_annotation_batches, paper_regions, paper_service

ROOT = Path(__file__).resolve().parents[4]


@pytest.fixture
def bridge():
    """Load the actual local MCP registry without starting a server or model."""
    spec = importlib.util.spec_from_file_location(
        "annotation_stage_bridge_test", ROOT / "docker/paper-agent/stage_bridge.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def envelope_type():
    """Compile the actual private envelope without importing unrelated runtime services."""
    tree = ast.parse((ROOT / "src/backend/app/api/llm4ad/paper_runtime.py").read_text())
    definition = next(
        node
        for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name == "_RegionToolRequest"
    )
    namespace = {
        "BaseModel": BaseModel,
        "Field": Field,
        "uuid": uuid,
        "Literal": Literal,
        "region_schemas": schemas,
    }
    exec(
        compile(ast.Module(body=[definition], type_ignores=[]), "paper_runtime_envelope", "exec"),
        namespace,
    )
    value = namespace["_RegionToolRequest"]
    value.model_rebuild(_types_namespace=namespace)
    return value


@pytest.mark.asyncio
async def test_manuscript_mcp_exposes_only_derived_review_outputs(bridge, monkeypatch):
    """List real tools and round-trip a reviewer opening without a live backend."""
    monkeypatch.setenv("LLM4AD_REVIEW_RECORD_URL", "https://obsolete.invalid")
    tools = {tool.name: tool for tool in await bridge.mcp.list_tools()}
    assert "record_reviewer_feedback" not in tools
    assert {
        "get_region_context",
        "get_workflow_context",
        "publish_research_revision",
    } <= tools.keys()
    context = tools["get_region_context"].description
    assert "paste and confirm" in context and "Add Review" in context
    publication = tools["publish_research_revision"].description
    assert "reviewer_response" in publication
    for term in ("citations", "quote", "path", "claim", "ac_summary", "evidence-led-stance.md"):
        assert term in publication
    sent = []

    def capture(request):
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"saved": True})

    client = httpx.AsyncClient
    monkeypatch.setattr(
        bridge.httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(capture), **kwargs),
    )
    monkeypatch.setenv("LLM4AD_REVISION_PUBLISH_URL", "https://local.invalid/revisions")
    monkeypatch.setenv("LLM4AD_STAGE_RUNTIME_TOKEN", "test-only")
    monkeypatch.setenv("LLM4AD_STAGE_WORKSPACE_ID", str(uuid.uuid4()))
    monkeypatch.setenv("LLM4AD_STAGE_RUN_ID", str(uuid.uuid4()))
    artifact = {
        "type": "reviewer_response",
        "review_id": str(uuid.uuid4()),
        "opening": "Thank you.",
    }
    arguments = {
        "summary": "One reviewer",
        "idempotency_key": "draft-1",
        "base_revision": "current",
        "artifact": artifact,
    }
    await bridge.mcp.call_tool("publish_research_revision", arguments)
    assert len(sent) == 1
    assert sent[0]["artifact"] == artifact
    assert sent[0]["base_revision"] == "current"


@pytest.mark.asyncio
async def test_batch_tools_register_typed_proposal_only_json_contracts(bridge):
    """The actual MCP registry exposes read/propose and no source-application tool."""
    tools = {tool.name: tool for tool in await bridge.mcp.list_tools()}
    assert {"read_annotation_batch", "propose_annotation_batch"} <= tools.keys()
    assert "apply_annotation_batch" not in tools
    schema = tools["propose_annotation_batch"].inputSchema
    assert set(schema["required"]) == {"request_id", "changes"}
    assert schema["properties"]["changes"]["type"] == "array"
    assert {"read_region_request", "propose_region_change"} <= tools.keys()


@pytest.mark.asyncio
async def test_real_native_batch_proposal_preserves_source_until_author_atomic_approval(
    regions, bridge, monkeypatch
):
    """Round-trip actual tool JSON across two chapters, then publish one approved version."""
    db, user, workspace, _review, _storage, _engine = regions
    workspace.mode = "proposal"
    db.add(workspace)
    db.commit()
    old = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    source = paper_service._persist_source_entries(
        db,
        workspace,
        old,
        [
            ("one.md", "A😀 first, repeated first.\r\n".encode()),
            ("two.md", b"Keep this chapter.\r\n"),
            ("image.png", b"\x89PNG\r\n\x1a\nuntouched"),
        ],
        change_summary="Native batch fixture",
    )
    snapshot = paper_regions.get_snapshot(db, user, workspace.id)
    first = next(item for item in snapshot.regions if item.title == "one.md")
    second = next(item for item in snapshot.regions if item.title == "two.md")
    batch = paper_annotation_batches.create_batch(
        db,
        user,
        workspace.id,
        schemas.PaperAnnotationBatchCreate(
            idempotency_key="native-batch-test",
            items=[
                schemas.PaperAnnotationItemCreate(
                    id=uuid.uuid4(),
                    region_id=first.id,
                    base_revision=first.revision,
                    selection=schemas.PaperRegionSelection(start=4, end=9, original_text="first"),
                    instruction="Clarify the first word",
                ),
                schemas.PaperAnnotationItemCreate(
                    id=uuid.uuid4(),
                    region_id=second.id,
                    base_revision=second.revision,
                    instruction="Rephrase this chapter",
                ),
            ],
        ),
    )
    envelope = envelope_type()
    calls = []

    async def local_call(operation, **payload):
        request = envelope(
            workspace_id=workspace.id, run_id=uuid.uuid4(), operation=operation, **payload
        )
        calls.append(operation)
        return paper_regions.runtime_operation(
            db,
            user,
            workspace.id,
            request.operation,
            request_id=request.request_id,
            replacement_text=request.replacement_text,
            reason=request.reason,
            changes=request.changes,
        )

    monkeypatch.setattr(bridge, "_region_call", local_call)
    claimed = await bridge.read_annotation_batch(str(batch.id))
    assert claimed["state"] == "processing"
    assert [item["id"] for item in claimed["items"]] == [str(item.id) for item in batch.items]
    changes = [
        {
            "annotation_id": str(batch.items[0].id),
            "replacement_text": "clear",
            "reason": "More precise",
        },
        {"annotation_id": str(batch.items[1].id), "replacement_text": "Revised second.\r\n"},
    ]
    candidate = await bridge.propose_annotation_batch(str(batch.id), changes)
    assert candidate["state"] == "candidate"
    assert calls == ["read_batch", "propose_batch"]
    assert workspace.active_source_version_id == source.id
    assert len(db.exec(select(models.PaperSourceVersion)).all()) == 2
    paper_annotation_batches.apply_batch(
        db,
        user,
        workspace.id,
        batch.id,
        schemas.PaperAnnotationApply(annotation_ids=[item.id for item in batch.items]),
    )
    updated = db.get(models.PaperSourceVersion, workspace.active_source_version_id)
    assert updated.parent_version_id == source.id
    assert len(db.exec(select(models.PaperSourceVersion)).all()) == 3
    assert dict(paper_service._source_entries(updated)) == {
        "one.md": "A😀 clear, repeated first.\r\n".encode(),
        "two.md": b"Revised second.\r\n",
        "image.png": b"\x89PNG\r\n\x1a\nuntouched",
    }


@pytest.mark.parametrize("operation", ["read_batch", "propose_batch"])
def test_private_batch_envelope_keeps_operation_and_typed_changes(operation):
    """New operations survive the actual private schema instead of being discarded."""
    value = envelope_type()(
        workspace_id=uuid.uuid4(),
        run_id=uuid.uuid4(),
        request_id=str(uuid.uuid4()),
        operation=operation,
        changes=[{"annotation_id": str(uuid.uuid4()), "replacement_text": "中文😀"}],
    )
    assert value.operation == operation
    assert value.changes[0].replacement_text == "中文😀"


def test_private_batch_envelope_rejects_malformed_candidate_members():
    """An unkeyed or untyped candidate never reaches the service layer."""
    with pytest.raises(ValidationError):
        envelope_type()(
            workspace_id=uuid.uuid4(),
            run_id=uuid.uuid4(),
            operation="propose_batch",
            request_id=str(uuid.uuid4()),
            changes=[{"replacement_text": "Missing identity"}],
        )
