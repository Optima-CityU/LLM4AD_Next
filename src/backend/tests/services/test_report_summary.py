"""Cover report evidence, context packing, and partial section recovery."""

import asyncio
import json
import re
import uuid
from pathlib import Path

from llm4ad.infra.provider.base import BaseProvider, GenerationResult

from app.schemas.report import ReportGenerateRequest, ReportStatus, ReportType
from app.services import report_service
from app.services.report_batches import estimate_prompt_tokens, pack_report_batches
from app.services.report_evidence import collect_report_evidence, render_report_coverage


def generated(identity: str, generation: int, **fields) -> dict:
    """Make a persisted candidate event."""
    return {"type": "generated", "data": {
        "id": identity, "generation": generation, "name": identity, **fields,
    }}


def test_technical_report_preserves_long_fields_and_relevant_events():
    """Keep the complete node description and metric object with run events."""
    description = "A precise technique. " * 150
    metrics = {f"case-{index}": index for index in range(100)}
    logs = [
        generated("node-1", 7, island_id=2, description=description, design_notes=description,
                  parent_ids=["node-0"], evaluation={"score": 9.5, "metrics": metrics},
                  code_artifacts=[{"file_path": "solve.py", "content": "source code"}]),
        {"type": "migration", "generation": 7, "migrants": [{"id": "node-1"}]},
        {"type": "log", "level": "WARNING", "message": "Assessment failed"},
        {"type": "log", "level": "INFO", "message": "Routine status"},
    ]
    request = ReportGenerateRequest(report_type=ReportType.TECH_CHANGE)
    evidence = collect_report_evidence(logs, request)

    assert evidence.nodes[0]["description"] == description
    assert evidence.nodes[0]["metrics"] == metrics
    assert "code_artifacts" not in evidence.nodes[0]
    assert "change_description" not in evidence.nodes[0]
    assert evidence.events == logs[1:3]
    assert "| 7 | 2 | 1 | 9.5 | 0 |" in render_report_coverage(evidence, request)


def test_batch_packing_preserves_records_and_splits_one_large_record():
    """Honor the entire prompt budget while retaining every byte of evidence."""
    records = [{"node_id": f"node-{i}", "description": "算法性能" * 50} for i in range(10)]
    records.append({"node_id": "long", "description": "A long description. " * 400})
    render = "Background and template\n{0}".format
    batches = pack_report_batches(records, render, max_prompt_tokens=480)

    assert all(estimate_prompt_tokens(batch.prompt) <= 480 for batch in batches)
    packed = [item for batch in batches for item in batch.records]
    assert [item for item in packed if "record_part" not in item] == records[:-1]
    restored = "".join(item["record_text"] for item in packed if item["node_id"] == "long")
    assert json.loads(restored) == records[-1]


def test_no_expected_evidence_placeholder_still_includes_records():
    """Preserve custom instructions even when the evidence placeholder was removed."""
    request = ReportGenerateRequest(
        report_type=ReportType.NODE_COMPARISON, node_ids=["a", "b"],
        prompt_template="Explain speed and quality in separate paragraphs.",
    )
    prompt = report_service._build_report_prompt(request, '{"node_id": "b"}', "")
    assert request.prompt_template in prompt
    assert '{"node_id": "b"}' in prompt


def test_champion_lineage_fills_missing_parents_from_checkpoints(tmp_path: Path):
    """Recover multiple ancestors in order without replacing the logged champion."""
    checkpoints = tmp_path / "llm4ad/run/checkpoints"
    checkpoints.mkdir(parents=True)
    grandparent = {"id": "root", "name": "Original", "generation": 0, "score": 0.5}
    parent = {"id": "parent", "name": "Earlier", "generation": 3, "parent_ids": ["root"], "score": 2}
    checkpoint = {"metadata": {"islands": [{"population": [parent, grandparent]}]}}
    (checkpoints / "checkpoint.json").write_text(json.dumps(checkpoint), encoding="utf-8")
    request = ReportGenerateRequest(report_type=ReportType.CHAMPION_BIRTH, best_node_id="best")
    logs = [generated("best", 5, parent_ids=["parent"], score=3)]

    with_archive = collect_report_evidence(logs, request, tmp_path)
    assert [node["node_id"] for node in with_archive.nodes] == ["root", "parent", "best"]
    assert [node["source"] for node in with_archive.nodes] == ["checkpoint", "checkpoint", "log"]
    assert with_archive.missing_ids == []

    legacy = collect_report_evidence(logs, request)
    assert [node["node_id"] for node in legacy.nodes] == ["best"]
    assert legacy.missing_ids == ["parent"]
    assert "缺少节点记录" in render_report_coverage(legacy, request)


def test_comparison_respects_selection_order():
    """Represent every requested node and show any missing identifier."""
    request = ReportGenerateRequest(
        report_type=ReportType.NODE_COMPARISON, node_ids=["b", "missing", "a"],
    )
    evidence = collect_report_evidence([generated("a", 0), generated("b", 1)], request)
    assert [node["node_id"] for node in evidence.nodes] == ["b", "a"]
    assert evidence.missing_ids == ["missing"]


async def test_incomplete_report_reuses_only_completed_batches(monkeypatch, tmp_path):
    """A model length stop stays partial and regeneration only calls missing batches."""
    calls: list[str] = []
    persisted = {}
    events = []
    fail = True

    class Provider:
        def get_model_info(self):
            return {"context_length": 2200}

        async def generate(self, prompt, **_):
            calls.append(prompt)
            if fail and '"node_id": "node-3"' in prompt:
                return GenerationResult(text="Partial text", finish_reason="length")
            return GenerationResult(text="Verified analysis.")

    def persist(_task_id, _report_type, status, content, error=None, **kwargs):
        persisted.update(status=status, content=content, error=error, sections=dict(kwargs["sections"]))
        return True

    monkeypatch.setattr(BaseProvider, "create", lambda *_args, **_kwargs: Provider())
    monkeypatch.setattr(report_service, "get_report_generation_id", lambda *_: "owner")
    monkeypatch.setattr(report_service, "clear_report_generation_id", lambda *_: None)
    monkeypatch.setattr(report_service, "push_report_chunk", lambda _id, _type, entry: events.append(entry))
    monkeypatch.setattr(report_service, "_persist_report", persist)
    request = ReportGenerateRequest(report_type=ReportType.TECH_CHANGE, language="en")
    logs = [generated(f"node-{index}", index, description="text " * 160) for index in range(8)]
    args = (uuid.uuid4(), "tech_change", {"type": "mock", "max_tokens": 256}, "owner", request, logs, "", tmp_path)
    await report_service._run_report_generation(*args, {})
    assert persisted["status"] == ReportStatus.FAILED
    assert "Regenerate to retry" in persisted["error"]
    assert events[-1]["type"] == "error"
    assert "Model stopped early (length)" in persisted["content"]
    assert persisted["sections"]
    expected_retry = len(calls) - len(persisted["sections"])
    assert expected_retry > 0

    fail = False
    calls.clear()
    await report_service._run_report_generation(*args, persisted["sections"])
    assert len(calls) == expected_retry
    assert persisted["status"] == ReportStatus.COMPLETED
    assert events[-1]["type"] == "done"
    assert "8** generations" in persisted["content"]


async def test_parallel_reports_emit_finished_batches_before_slow_first_batch(monkeypatch, tmp_path):
    """A pending batch does not delay saved sections or refreshed SSE progress."""
    first_started = asyncio.Event()
    release_first = asyncio.Event()
    progress_refreshed = asyncio.Event()
    persisted = []
    events = []

    class Provider:
        def get_model_info(self):
            return {"context_length": 2200}

        async def generate(self, prompt, **_):
            index = int(re.search(r"This is batch (\d+) of", prompt)[1])
            if index == 1:
                first_started.set()
                await release_first.wait()
            return GenerationResult(text=f"Analysis output {index}.")

    def persist(_task_id, _report_type, status, content, *_args, **_kwargs):
        persisted.append((status, content))
        return True

    def push(_task_id, _report_type, entry):
        if events and entry == events[-1] and entry.get("completed", 0) > 0:
            progress_refreshed.set()
        events.append(entry)

    monkeypatch.setattr(BaseProvider, "create", lambda *_args, **_kwargs: Provider())
    monkeypatch.setattr(report_service, "get_report_generation_id", lambda *_: "owner")
    monkeypatch.setattr(report_service, "clear_report_generation_id", lambda *_: None)
    monkeypatch.setattr(report_service, "renew_report_generation_id", lambda *_: True)
    monkeypatch.setattr(report_service, "_REPORT_LEASE_REFRESH_SECONDS", 0.01)
    monkeypatch.setattr(report_service, "push_report_chunk", push)
    monkeypatch.setattr(report_service, "_persist_report", persist)
    request = ReportGenerateRequest(report_type=ReportType.TECH_CHANGE, language="en")
    logs = [generated(f"node-{index}", index, description="text " * 160) for index in range(8)]
    task = asyncio.create_task(report_service._run_report_generation(
        uuid.uuid4(), "tech_change", {"type": "mock", "max_tokens": 256}, "owner", request, logs, "", tmp_path, {},
    ))
    try:
        await asyncio.wait_for(first_started.wait(), timeout=2)
        await asyncio.wait_for(progress_refreshed.wait(), timeout=2)
        assert not task.done()
        assert any("Analysis output 2." in event.get("content", "") for event in events)
        assert all("Analysis output 1." not in event.get("content", "") for event in events)
        assert any("Analysis output 2." in content for _, content in persisted)
    finally:
        release_first.set()
        await asyncio.wait_for(task, timeout=2)

    status, content = persisted[-1]
    assert status == ReportStatus.COMPLETED
    order = [int(index) for index in re.findall(r"Analysis output (\d+)\.", content)]
    assert order == sorted(order) and len(order) > 1
