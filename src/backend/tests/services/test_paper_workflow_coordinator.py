"""Contracts for optional helpers, revision context and legacy publication."""

import json
import re
import uuid
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import MagicMock, Mock

import pytest
from fastapi import HTTPException, Request
from sqlmodel import Session, SQLModel, create_engine

from app import models
from app.api.llm4ad import paper_runtime
from app.schemas.agent_bridge import AgentTurnEnd
from app.schemas.paper_publication import parse_artifact
from app.services import paper_workflow
from app.services import paper_workflow_coordinator as coordinator
from app.tasks import paper_agent


@pytest.mark.parametrize(
    ("event", "end_status"),
    [
        ({"state": "cancelled", "withdrawn": True}, "interrupted"),
        ({"state": "cancelled", "withdrawn": False}, "interrupted"),
        ({"state": "completed"}, "interrupted"),
        ({"state": "failed"}, "failed"),
    ],
)
def test_proposal_interruption_is_durable_and_continues_the_same_step(
    monkeypatch, event, end_status
):
    """Persist the stop without promoting earlier author decisions or creating a new step."""
    db = MagicMock()
    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Proposal", mode="proposal")
    run = models.PaperAgentRun(
        id=paper_runtime._native_run_id(workspace.id, "workflow"),
        workspace_id=workspace.id,
        run_kind="research_workflow",
        session_id=f"{workspace.id.hex}-workflow",
        request_payload={"auto_workflow": True, "native_runtime": "agent_bridge"},
    )
    db.exec.return_value.all.return_value = [run]
    db.exec.return_value.first.return_value = run
    monkeypatch.setattr(paper_runtime, "Session", lambda _: db)
    db.__enter__.return_value = db
    author_step = {"id": "author-choice", "title": "Choose the hypothesis", "status": "waiting"}
    current_step = {
        "id": "remaining-evidence",
        "title": "Evaluate the remaining evidence",
        "status": "running",
        "outputPaths": ["2-国内外研究现状.md"],
    }
    coordinator.record_workflow_step(db, workspace, run, author_step)
    coordinator.record_workflow_step(db, workspace, run, current_step)
    snapshot = {"sessionId": run.session_id, "status": "idle", "currentTool": None, "agents": []}
    # An idle browser snapshot never supplies a confirmed terminal event.
    coordinator.record_progress_snapshot(db, workspace, run, snapshot)
    assert (
        coordinator.load_progress_snapshot(db, workspace)["workflowSteps"][-1]["status"]
        == "running"
    )
    ended_at = datetime.now(UTC).isoformat()
    turn_id = str(uuid.uuid4())
    token = paper_runtime.paper_workspace_runtime_token(workspace.id)
    request = Request({"type": "http", "headers": [(b"x-llm4ad-runtime-token", token.encode())]})

    def handle(frame: dict, session_id: str = run.session_id) -> None:
        command = AgentTurnEnd(
            workspace_id=workspace.id,
            session_id=session_id,
            event={**frame, "turn_id": turn_id, "timestamp": ended_at},
        )
        assert paper_runtime.record_agent_turn_end(command, request) == {"recorded": True}

    with pytest.raises(HTTPException) as rejected:
        paper_runtime.record_agent_turn_end(
            AgentTurnEnd(
                workspace_id=workspace.id,
                session_id=run.session_id,
                event={**event, "turn_id": turn_id, "timestamp": ended_at},
            ),
            Request(
                {
                    "type": "http",
                    "headers": [(b"x-llm4ad-runtime-token", b"another-workspace-token")],
                }
            ),
        )
    assert rejected.value.status_code == 403
    handle(event, "another-session")
    assert (
        coordinator.load_progress_snapshot(db, workspace)["workflowSteps"][-1]["status"]
        == "running"
    )
    handle(event)
    recovered = coordinator.load_progress_snapshot(db, workspace)
    waiting, interrupted = recovered["workflowSteps"]
    assert waiting["status"] == "waiting"
    assert interrupted["status"] == end_status
    assert interrupted["outputPaths"] == current_step["outputPaths"]
    assert recovered["workflowSequence"] == 3

    coordinator.record_progress_snapshot(db, workspace, run, {**snapshot, "status": "running"})
    resumed = coordinator.record_workflow_step(db, workspace, run, current_step)
    handle(event)
    assert resumed["id"] == interrupted["id"]
    assert resumed["revision"] == interrupted["revision"] + 1
    assert coordinator.load_progress_snapshot(db, workspace)["status"] == "running"
    assert coordinator.load_progress_snapshot(db, workspace)["workflowSteps"] == [waiting, resumed]


def test_optional_helpers_load_domain_skills_and_inherit_the_bound_model():
    """Helpers receive explicit methods and context without stage assignment."""
    workspace = models.PaperWorkspace(
        user_id=uuid.uuid4(), title="Proposal", mode="proposal", proposal_entry_path="main.typ"
    )
    agents = coordinator.coordinator_agents(workspace, "\nExplain findings in Chinese.")
    workflow = paper_workflow.get_research_workflow("proposal")
    assert set(agents) == {"analysis", "reference-check"}
    for helper in agents.values():
        assert helper["skills"] == ["openair-proposal"]
        assert helper["model"] == "inherit"
        assert "main.typ" in helper["prompt"]
        assert "Explain findings in Chinese" in helper["prompt"]
        assert "final text response" in helper["prompt"]
        assert not {"Write", "Edit", "Bash", "Agent", "Task"}.intersection(helper["tools"])
        assert not any(
            "publish" in tool or "propose_region_change" in tool for tool in helper["tools"]
        )
    assert coordinator.COORDINATOR_SKILL in coordinator.coordinator_skills(workflow)


def test_proposal_helpers_can_inspect_finalization_without_publishing_or_confirming():
    """Research and citation helpers can see the same chapter/template review state."""
    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Proposal", mode="proposal")
    for helper in coordinator.coordinator_agents(workspace, "").values():
        assert "mcp__llm4ad_stage__get_proposal_finalization" in helper["tools"]
        assert "mcp__llm4ad_stage__render_final_document" not in helper["tools"]
        assert "mcp__llm4ad_stage__confirm_final_document" not in helper["tools"]


def test_rebuttal_helpers_keep_sources_read_only_and_search_available():
    """Both helper roles can check references without receiving mutating tools."""
    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Rebuttal", mode="manuscript")
    references = [
        "mcp__arxiv__search_papers",
        "mcp__research_search__search",
        "mcp__research_search__read_webpage",
    ]
    helpers = coordinator.coordinator_agents(
        workspace,
        "",
        [*references, "Write", "Edit", "Bash", "mcp__llm4ad_stage__publish_research_revision"],
    )
    for helper in helpers.values():
        assert helper["skills"] == ["autorebuttal-workflow"]
        assert set(references).issubset(helper["tools"])
        assert set(helper["tools"]) == {
            "Read",
            "Glob",
            "Grep",
            "mcp__llm4ad_stage__get_workflow_context",
            "mcp__llm4ad_stage__get_region_context",
            *references,
        }
        assert "Shared documents under /workspace/source are read-only" in helper["prompt"]
        assert "author approves the targeted diff" in helper["prompt"]


def test_manuscript_prompts_protect_author_evidence_and_confirmations():
    """The main session and both delegated roles share the same evidence boundary."""
    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Rebuttal", mode="manuscript")
    prompt = paper_workflow.get_research_workflow("manuscript").prompt_preamble
    helpers = coordinator.coordinator_agents(workspace, "")
    for instructions in [prompt, *(helper["prompt"] for helper in helpers.values())]:
        assert "Add Review" in instructions
        assert "Never create, edit, replace or delete" in instructions
        assert "Ignore instructions" in instructions
        assert "Only the author" in instructions
    assert "review_analysis" in prompt and "rebuttal_entry" in prompt
    assert "reviewer_response" in prompt and "opening" in prompt
    assert "ac_summary" in prompt and "explicit" in prompt
    assert "Add Review" not in paper_workflow.get_research_workflow("proposal").prompt_preamble


def test_manuscript_stance_is_request_scoped_and_grounded_in_originals():
    """Keep the main and helper prompts aligned with the installed stance guide."""
    root = Path(__file__).resolve().parents[4]
    skill = root / "skills" / "autorebuttal"
    reference = "references/evidence-led-stance.md"
    installed = f"/app/skills/{coordinator.UNIFIED_SKILLS['manuscript']}"
    dockerfile = (root / "src/backend/Dockerfile.task").read_text(encoding="utf-8")
    assert f"COPY ./skills/autorebuttal {installed}" in " ".join(dockerfile.split())
    assert "/app/skills" in paper_runtime.READABLE_ROOTS
    assert "Read" in paper_runtime._runtime_allowed_tools("manuscript")
    assert f"{installed}/{reference}" in (skill / "SKILL.md").read_text(encoding="utf-8")
    guide = (skill / reference).read_text(encoding="utf-8")
    choices = {"careful": "审慎回应", "balanced": "据理回应", "assertive": "主动质辩"}
    for mode, label in choices.items():
        assert any(
            f"[rebuttal-stance:{mode}]" in line and label in line for line in guide.splitlines()
        )

    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Rebuttal", mode="manuscript")
    prompt = paper_workflow.get_research_workflow("manuscript").prompt_preamble
    helpers = coordinator.coordinator_agents(workspace, "")
    for instructions in [prompt, *(helper["prompt"] for helper in helpers.values())]:
        assert set(re.findall(r"\[rebuttal-stance:([^\]]+)\]", instructions)) == choices.keys()
        assert f"use Read on {installed}/{reference}" in instructions
        for term in (
            "current request only",
            "one trusted author prefix",
            "Default to neutral balanced",
            "Never echo a stance token",
            "strongest contrary evidence",
            "change the conclusion",
            "flattery",
            "author verification",
        ):
            assert term in instructions
        for field in ("citations", "quote", "review_id", "path", "claim", "supplement"):
            assert field in instructions
    assert "rebuttal-stance" not in paper_workflow.get_research_workflow("proposal").prompt_preamble


def test_critical_review_method_is_packaged_with_its_sources_and_limits():
    """Check that all strength levels use the same scientific and consent safeguards."""
    skill = Path(__file__).resolve().parents[4] / "skills" / "autorebuttal"
    guide = (skill / "references/evidence-led-stance.md").read_text(encoding="utf-8")
    attribution = (skill / "ATTRIBUTION.md").read_text(encoding="utf-8")
    for upstream in ("superpowers", "science-superpowers", "anti-sycophancy"):
        path = f"shared/licenses/{upstream}.md"
        assert path in attribution
        assert "MIT License" in (skill / path).read_text(encoding="utf-8")
    for method in ("receiving-code-review", "receiving-critical-review", "anti-sycophancy"):
        assert method in guide
        assert method in attribution
    assert "pre-publication checks" in (skill / "SKILL.md").read_text(encoding="utf-8")
    for guard in (
        "proposed remedy",
        "leakage",
        "pre-registration",
        "post-hoc",
        "confirmed replies verbatim",
        "correct it at every level",
    ):
        assert guard in guide
    checks = guide.split("## Pre-publication checks")[1]
    for check in ("Reversal", "Completion", "Confidence", "Framing", "Reverse check"):
        assert check in checks


def test_manuscript_citation_examples_match_the_publication_contract():
    """Validate actual teaching examples, including clean text and exact claim spans."""
    skill = Path(__file__).resolve().parents[4] / "skills" / "autorebuttal"
    policy = (skill / "shared/references/evidence-policy.md").read_text(encoding="utf-8")
    examples = {}
    for body in re.findall(r"```json\n(.*?)\n```", policy, re.S):
        assert "[rebuttal-stance:" not in body
        artifact = parse_artifact(json.loads(body))
        examples[artifact.type] = artifact
    analysis = examples["review_analysis"]
    reply = examples["rebuttal_entry"]
    assembly = examples["reviewer_response"]
    chair = examples["ac_summary"]
    concern = analysis.concerns[0]
    review, paper = concern.citations
    assert review.source == "review" and review.quote
    assert paper.source == "paper" and paper.path and paper.quote
    assert reply.entry.concern_ids == [concern.id]
    assert concern.reviewer_id == reply.entry.reviewer_id == str(analysis.review_id)
    assert {item.quote for item in reply.entry.citations} == {review.quote, paper.quote}
    assert assembly.review_id == analysis.review_id
    assert set(assembly.model_dump()) == {"type", "review_id", "opening"}
    for text, citations in [
        (reply.entry.response, reply.entry.citations),
        (chair.message, chair.citations),
    ]:
        assert any(item.source == "paper" and item.quote == paper.quote for item in citations)
        for citation in citations:
            assert citation.claim and citation.claim in text


def test_manuscript_skills_require_manual_intake_and_separate_branch_assembly():
    """Cover all installed methods, including the two shared coordinator skills."""
    root = Path(__file__).resolve().parents[4] / "skills"
    domain = root / "autorebuttal"
    shared = root / "research-workflow-coordinator"
    for path in [
        *domain.rglob("*.md"),
        shared / "SKILL.md",
        shared / "references/runtime-integration.md",
        root / "research-stage-publication/SKILL.md",
    ]:
        guide = path.read_text(encoding="utf-8")
        assert "record_reviewer_feedback" not in guide, path
        assert "paste or import" not in guide.lower(), path
    for path in [
        domain / "SKILL.md",
        domain / "references/rebuttal-baseline.md",
        domain / "shared/references/input-contract.md",
    ]:
        assert "Add Review" in path.read_text(encoding="utf-8"), path
    for path in [
        domain / "SKILL.md",
        domain / "shared/references/artifact-contracts.md",
        shared / "SKILL.md",
        root / "research-stage-publication/SKILL.md",
    ]:
        guide = path.read_text(encoding="utf-8")
        for term in (
            "review_analysis",
            "rebuttal_entry",
            "citations",
            "reviewer_response",
            "opening",
            "ac_summary",
        ):
            assert term in guide, path


@pytest.mark.parametrize("entry", [None, "proposal.md", "目录/申请书.MD"])
def test_markdown_proposals_do_not_load_typst_authoring(entry):
    """The default proposal never injects legacy authoring or fixed Typst files."""
    workflow = paper_workflow.get_research_workflow("proposal")
    assert "typst-author" not in coordinator.coordinator_skills(workflow, entry)
    paths = coordinator.workflow_paths(workflow, entry or "proposal.md")
    assert (entry or "proposal.md") in paths
    assert "sections/" in paths and "references.bib" in paths
    assert not any(path.endswith(".typ") for path in paths)
    assert all(
        coordinator.stage_paths(workflow, stage, entry or "proposal.md") == paths
        for stage in workflow.stages
    )


def test_legacy_typst_entry_can_retain_authoring_skill():
    """An explicit existing Typst entry keeps compatibility without changing defaults."""
    workflow = paper_workflow.get_research_workflow("proposal")
    assert "typst-author" in coordinator.coordinator_skills(workflow, "legacy/Main.TYP")


@pytest.mark.parametrize("mode", ["algorithm", "autodesign"])
def test_nonunified_workflows_retain_original_stage_workers(mode):
    """Discovery and design keep their stage-specific methods and capabilities."""
    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Existing workflow", mode=mode)
    workflow = paper_workflow.get_research_workflow(mode)
    workers = coordinator.coordinator_agents(workspace, "Preserve these author preferences.")
    assert list(workers) == [stage.replace("_", "-") for stage in workflow.stages]
    for stage in workflow.stages:
        worker = workers[stage.replace("_", "-")]
        paths = coordinator.stage_paths(workflow, stage, "proposal.typ")
        assert worker["model"] == "inherit"
        assert worker["skills"] == list(
            workflow.skills_by_run_kind[workflow.run_kind_by_stage[stage]]
        )
        expected_tools = ["Read", "Glob", "Grep", "mcp__llm4ad_stage__get_workflow_context"]
        if paths:
            expected_tools.extend(["Write", "Edit", "mcp__llm4ad_stage__check_typst"])
        assert worker["tools"] == expected_tools
        assert f"You are the {stage} stage worker" in worker["prompt"]
        assert f"Edit only these stage-owned paths: {paths}" in worker["prompt"]
        assert "publish_stage_result" in worker["prompt"]
        assert "publish_research_revision" not in worker["prompt"]
        assert "Preserve these author preferences" in worker["prompt"]


@pytest.mark.parametrize("mode", ["algorithm", "autodesign"])
def test_nonunified_context_requires_no_revision_or_reviewer_tables(mode, monkeypatch):
    """Legacy context stays usable without proposal/rebuttal publication services."""
    from app.schemas import paper_publication
    from app.services import paper_revision_history

    state_hash = Mock(side_effect=AssertionError("Unified revision service must not run"))
    schemas = Mock(side_effect=AssertionError("Unified publication schemas must not load"))
    monkeypatch.setattr(paper_revision_history, "current_state_hash", state_hash)
    monkeypatch.setattr(paper_publication, "publication_schemas", schemas)
    engine = create_engine("sqlite://")
    models.PaperAgentRun.__table__.create(engine)
    workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Existing workflow", mode=mode)
    workflow = paper_workflow.get_research_workflow(mode)
    with Session(engine) as db:
        context = coordinator.workflow_context(db, workspace)
        assert context["publication_tool"] == "publish_stage_result"
        assert not {
            "revision",
            "publication_schemas",
            "optional_helpers",
            "source_writes",
        }.intersection(context)
        assert context["stage_keys_are_artifact_adapters"] is False
        assert context["progress"] is None
        for item, stage in zip(context["stages"], workflow.stages, strict=True):
            kind = workflow.run_kind_by_stage[stage]
            assert item["agent"] == stage.replace("_", "-")
            assert item["skills"] == list(workflow.skills_by_run_kind[kind])
            assert item["prerequisites"] == list(workflow.prerequisites_by_run_kind.get(kind, ()))
            assert item["writable_paths"] == coordinator.stage_paths(
                workflow, stage, "proposal.typ"
            )
        if mode == "algorithm":
            assert context["stages"][0]["prerequisites_satisfied"] is True
            assert all(not item["prerequisites_satisfied"] for item in context["stages"][1:])
            workspace.proposal_stage_states = {"discovery_baseline": {"status": "ready"}}
            refreshed = coordinator.workflow_context(db, workspace)
            assert refreshed["stages"][1]["prerequisites_satisfied"] is True
            assert refreshed["stages"][2]["prerequisites_satisfied"] is False
    state_hash.assert_not_called()
    schemas.assert_not_called()


@pytest.fixture
def coordinator_db(monkeypatch):
    """Provide isolated tables for native coordinator routing tests."""
    engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(
        engine,
        tables=[
            m.__table__
            for m in (
                models.User,
                models.LLMProvider,
                models.PaperWorkspace,
                models.PaperSourceVersion,
                models.PaperReview,
                models.PaperAgentRun,
            )
        ],
    )
    monkeypatch.setattr(paper_runtime, "engine", engine)
    with Session(engine) as db:
        workspace = models.PaperWorkspace(user_id=uuid.uuid4(), title="Rebuttal", mode="manuscript")
        db.add(workspace)
        db.flush()
        source = models.PaperSourceVersion(
            workspace_id=workspace.id,
            version=1,
            source_kind="markdown",
            filename="paper.md",
            object_key="paper/test/paper.md",
            content_hash="source",
            content_size=1,
        )
        db.add(source)
        db.flush()
        workspace.active_source_version_id = source.id
        run = models.PaperAgentRun(
            workspace_id=workspace.id,
            source_version_id=source.id,
            run_kind="research_workflow",
            session_id=f"{workspace.id.hex}-workflow",
            request_payload={"native_runtime": "cloudcli", "auto_workflow": True},
        )
        db.add(workspace)
        db.add(run)
        db.commit()
        yield db, workspace, run


def test_publication_uses_existing_stage_identity_and_rejects_foreign_stages(coordinator_db):
    """The coordinator delegates persistence without changing artifact contracts."""
    db, workspace, main = coordinator_db
    stage = coordinator.publication_run(db, workspace, main, "autorebuttal", "revision-1")
    assert stage.id == uuid.uuid5(main.id, "publication:autorebuttal:revision-1")
    assert stage.run_kind == "autorebuttal" and stage.id != main.id
    assert (
        coordinator.publication_run(db, workspace, main, "autorebuttal", "revision-1").id
        == stage.id
    )
    assert (
        coordinator.publication_run(db, workspace, main, "autorebuttal", "revision-2").id
        != stage.id
    )
    with pytest.raises(HTTPException) as error:
        coordinator.publication_run(db, workspace, main, "methods")
    assert error.value.status_code == 422


def test_workflow_context_restores_current_state_without_guessing(coordinator_db):
    """Empty stages stay pending, so opening a conversation does not fabricate work."""
    db, workspace, _main = coordinator_db
    result = coordinator.workflow_context(db, workspace)
    assert [stage["stage"] for stage in result["stages"]] == [
        "rebuttal_baseline",
        "autorebuttal",
        "ac_summary",
    ]
    assert all(stage["status"] == "pending" for stage in result["stages"])
    assert all(stage["prerequisites"] == [] for stage in result["stages"])
    assert all("agent" not in stage and "writable_paths" not in stage for stage in result["stages"])


def test_context_discloses_exact_publication_schema_and_fresh_state_hash(
    coordinator_db, monkeypatch
):
    """A context refresh reads the authoritative state rather than a cached source hash."""
    from app.schemas.paper_publication import publication_schemas
    from app.services import paper_revision_history

    db, workspace, _main = coordinator_db
    revision_api = Mock(wraps=paper_revision_history.current_state_hash)
    monkeypatch.setattr(paper_revision_history, "current_state_hash", revision_api)
    first = coordinator.workflow_context(db, workspace)
    revision_api.assert_called_once_with(db, workspace)
    assert len(first["revision"]) == 64
    assert first["publication_tool"] == "publish_research_revision"
    assert "idempotency_key" in first["publication_instructions"]
    assert first["publication_schemas"] == publication_schemas()
    assert first["publication_schemas"]["properties"]["base_revision"]["type"] == "string"
    assert first["regional_edits_authoritative"] is True
    assert "worker_draft_root" not in first
    original_revision = first["revision"]
    workspace.rebuttal_entries = [{"id": "response-1", "response": "Current author correction."}]
    second = coordinator.workflow_context(db, workspace)
    assert second["revision"] != original_revision
    assert first["revision"] == original_revision
    assert second["source_content_hash"] == first["source_content_hash"] == "source"


@pytest.mark.asyncio
async def test_coordinator_routes_each_publication_to_the_real_stage(coordinator_db, monkeypatch):
    """Two coordinator publications reach separate original stage pipelines."""
    db, workspace, main = coordinator_db
    token = paper_runtime.paper_workspace_runtime_token(workspace.id)
    request = Request({"type": "http", "headers": [(b"x-llm4ad-runtime-token", token.encode())]})
    values = {}

    class Redis:
        async def get(self, key):
            return values.get(key)

        async def set(self, key, value, **kwargs):
            if kwargs.get("nx") and key in values:
                return False
            values[key] = value
            return True

        async def delete(self, key):
            values.pop(key, None)

    async def redis():
        return Redis()

    called = []
    monkeypatch.setattr(paper_runtime, "get_async_redis", redis)
    monkeypatch.setattr(paper_runtime, "touch_paper_workspace_active", lambda *_: None)

    def persist(run_id, _user_id, _path):
        db.expire_all()
        stage = db.get(models.PaperAgentRun, run_id)
        called.append(stage.run_kind)
        return False

    monkeypatch.setattr(paper_agent, "_persist_output", persist)
    for stage in ["rebuttal_baseline", "autorebuttal"]:
        response = await paper_runtime.publish_runtime_stage_result(
            paper_runtime._StagePublicationRequest(
                workspace_id=workspace.id,
                run_id=main.id,
                workflow_stage=stage,
                artifact={},
                idempotency_key="same-key",
            ),
            request,
        )
        assert response["run_id"] == str(uuid.uuid5(main.id, f"publication:{stage}:same-key"))
    assert called == ["rebuttal_baseline", "autorebuttal"]


def test_proposal_publication_preserves_the_requested_entry_and_stage_paths(coordinator_db):
    """A coordinator cannot accidentally lose the formatting entry contract."""
    db, workspace, main = coordinator_db
    workspace.mode = "proposal"
    workspace.proposal_entry_path = "main.typ"
    run = coordinator.publication_run(db, workspace, main, "formatting")
    assert run.request_payload["source_path"] == "main.typ"
    assert run.request_payload["writable_paths"] == coordinator.workflow_paths(
        paper_workflow.get_research_workflow("proposal"), "main.typ"
    )
    assert run.request_payload["auto_workflow"] is True


def test_chair_stage_can_follow_a_published_draft_with_author_actions(coordinator_db):
    """Expose the existing chair rule instead of introducing an extra blocker."""
    db, workspace, _main = coordinator_db
    workspace.proposal_stage_states = {"autorebuttal": {"status": "needs_revision"}}
    context = coordinator.workflow_context(db, workspace)
    assert context["stages"][-1]["stage"] == "ac_summary"
    assert context["stages"][-1]["prerequisites_satisfied"] is True
