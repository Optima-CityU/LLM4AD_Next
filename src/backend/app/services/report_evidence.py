"""Collect and summarize the evidence available to evolution reports."""

import json
import math
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from app.schemas.report import ReportGenerateRequest, ReportType
from app.utils.log_persist import sanitize_for_json


@dataclass
class ReportEvidence:
    """Report records and their coverage, independent of model output."""

    nodes: list[dict] = field(default_factory=list)
    events: list[dict] = field(default_factory=list)
    missing_ids: list[str] = field(default_factory=list)

    @property
    def records(self) -> list[dict]:
        """Return the complete evidence selected for this report."""
        return self.nodes + self.events


def _node_evidence(data: dict, source: str) -> dict:
    """Keep analyses, metrics and ancestry while excluding runtime payloads."""
    evaluation = data.get("evaluation")
    evaluation = evaluation if isinstance(evaluation, dict) else {}
    metadata = data.get("generation_meta")
    metadata = metadata if isinstance(metadata, dict) else {}
    description = data.get("description")
    change = metadata.get("change_description") or data.get("design_notes")
    node = {
        "node_id": str(data["id"]),
        "source": source,
        "generation": data.get("generation"),
        "island_id": data.get("island_id"),
        "parent_ids": data.get("parent_ids"),
        "name": data.get("name"),
        "description": description,
        "key_innovations": data.get("key_innovations"),
        "score": evaluation.get("score", data.get("score")),
        "success": evaluation.get("success"),
        "metrics": evaluation.get("metrics", data.get("metrics")),
        "operator": metadata.get("operator_name") or metadata.get("operator"),
        "change_description": change if change != description else None,
        "error": evaluation.get("error") or data.get("error"),
        "evaluation_failure": data.get("evaluation_failure"),
        "changed_files": data.get("changed_files"),
    }
    return sanitize_for_json({key: value for key, value in node.items() if value is not None})


def _archive_nodes(workspace: Path, nodes: dict[str, dict], *, include_checkpoints: bool = True) -> None:
    """Index node snapshots from canonical workspace files, latest first."""
    for relative, pattern, source in (
        ("llm4ad/run/generated", "*.json", "generated"),
        ("llm4ad/run/best", "metadata.json", "best"),
        ("llm4ad/run/checkpoints", "*.json", "checkpoint"),
    ):
        directory = workspace / relative
        if (source == "checkpoint" and not include_checkpoints) or directory.resolve() != directory:
            continue
        for path in sorted(directory.glob(pattern), reverse=True):
            try:
                if path.resolve() != path or not path.is_file():
                    continue
                pending = [json.loads(path.read_text(encoding="utf-8"))]
            except (OSError, ValueError, RecursionError):
                continue
            while pending:
                data = pending.pop()
                if isinstance(data, list):
                    pending.extend(data)
                elif isinstance(data, dict):
                    if data.get("id") and "generation" in data and "name" in data:
                        identity = str(data["id"])
                        if identity not in nodes:
                            nodes[identity] = _node_evidence(data, source)
                    elif source == "checkpoint":
                        pending.extend(data.values())


def _parents(node: dict) -> list[str]:
    """Return the recorded parent identifiers."""
    parents = node.get("parent_ids")
    return [str(parent) for parent in parents if parent] if isinstance(parents, list) else []


def _lineage(nodes: dict[str, dict], best: str) -> tuple[list[dict], list[str]]:
    """Return ancestors in dependency order and identify missing records."""
    visited: set[str] = set()
    missing: list[str] = []
    ordered: list[dict] = []
    pending = [(best, False)]
    while pending:
        identity, parents_visited = pending.pop()
        if parents_visited:
            ordered.append(nodes[identity])
        elif identity not in visited:
            visited.add(identity)
            node = nodes.get(identity)
            if node is None:
                missing.append(identity)
                continue
            pending.append((identity, True))
            pending.extend((parent, False) for parent in reversed(_parents(node)))
    return ordered, missing


def collect_report_evidence(
    logs: list[dict], request: ReportGenerateRequest, workspace: Path | None = None,
) -> ReportEvidence:
    """Select evidence for the requested report.

    Args:
        logs: Persisted or live task log records, in time order.
        request: Report type and requested node identifiers.
        workspace: Authorized task workspace for historical node lookups.

    Returns:
        Evidence and explicit gaps for the requested report.
    """
    nodes: dict[str, dict] = {}
    events = []
    routine_logs = []
    for entry in logs:
        kind = entry.get("type")
        data = entry.get("data")
        if kind == "generated" and isinstance(data, dict) and data.get("id"):
            nodes[str(data["id"])] = _node_evidence(data, "log")
        elif kind in ("error", "migration", "island_diversity_metrics") or (
            kind in ("log", "print") and str(entry.get("level", "")).upper() in ("ERROR", "WARNING", "CRITICAL")
        ):
            events.append({key: value for key, value in entry.items() if key != "traceback"})
        elif kind in ("log", "print") and entry.get("message"):
            routine_logs.append(entry)

    if request.report_type == ReportType.TECH_CHANGE:
        if workspace:
            _archive_nodes(workspace, nodes, include_checkpoints=False)
        return ReportEvidence(list(nodes.values()), events if nodes else events + routine_logs)

    if request.report_type == ReportType.CHAMPION_BIRTH:
        best = request.best_node_id or ""
        ordered, missing = _lineage(nodes, best)
        if missing and workspace:
            _archive_nodes(workspace, nodes)
            ordered, missing = _lineage(nodes, best)
        return ReportEvidence(ordered, missing_ids=missing)

    ids = list(dict.fromkeys(request.node_ids or ()))
    if workspace and any(identity not in nodes for identity in ids):
        _archive_nodes(workspace, nodes)
    return ReportEvidence(
        [nodes[identity] for identity in ids if identity in nodes],
        missing_ids=[identity for identity in ids if identity not in nodes],
    )


def render_report_coverage(evidence: ReportEvidence, request: ReportGenerateRequest) -> str:
    """Render exact evidence coverage and scores in the report's language."""
    zh = request.language == "zh"
    # Only IDs and typed numeric fields are interpolated into this table.
    groups: dict[tuple[int, str], list[dict]] = defaultdict(list)
    for node in evidence.nodes:
        generation = node.get("generation")
        island = node.get("island_id")
        if isinstance(generation, int):
            groups[(generation, str(island) if isinstance(island, int) else "—")].append(node)
    generations = {gen for gen, _ in groups}
    sources = Counter(node.get("source") for node in evidence.nodes)
    archive_count = len(evidence.nodes) - sources["log"]
    header = "## 证据覆盖" if zh else "## Evidence coverage"
    if zh:
        overview = f"节点 **{len(evidence.nodes)}** 个，覆盖 **{len(generations)}** 代，另含 **{len(evidence.events)}** 条事件。"
        recovered = f"其中 {archive_count} 个节点由运行产物补齐。"
        gap = "缺少节点记录"
    else:
        overview = f"**{len(evidence.nodes)}** nodes across **{len(generations)}** generations, plus **{len(evidence.events)}** events."
        recovered = f"Run artifacts supplied {archive_count} node records."
        gap = "Missing node records"
    lines = [header, "", overview]
    if archive_count:
        lines += ["", recovered]
    if evidence.missing_ids:
        lines += ["", f"{gap} · " + ", ".join(_code(identity) for identity in evidence.missing_ids)]

    if request.report_type == ReportType.TECH_CHANGE and groups:
        headings = "| 代 | 岛屿 | 节点 | 最高 score | 评估失败 |" if zh else "| Generation | Island | Nodes | Highest score | Evaluation failures |"
        lines += ["", headings, "| ---: | ---: | ---: | ---: | ---: |"]
        for (generation, island), nodes in sorted(groups.items()):
            scores = [node["score"] for node in nodes if _score(node.get("score")) and not _failed(node)]
            failures = sum(_failed(node) for node in nodes)
            lines.append(f"| {generation} | {island} | {len(nodes)} | {_format_score(max(scores) if scores else None)} | {failures} |")
    elif evidence.nodes:
        headings = "| 节点 | 代 | score | 父节点 |" if zh else "| Node | Generation | Score | Parents |"
        lines += ["", headings, "| --- | ---: | ---: | --- |"]
        for node in evidence.nodes:
            generation = node.get("generation")
            parents = ", ".join(_code(parent) for parent in _parents(node)) or "—"
            lines.append(
                f"| {_code(node['node_id'])} | {generation if isinstance(generation, int) else '—'} "
                f"| {_format_score(node.get('score'))} | {parents} |"
            )
    return "\n".join(lines)


def _code(value: Any) -> str:
    """Escape a recorded ID for inline use in Markdown."""
    return "`" + str(value).replace("`", "").replace("|", "\\|").replace("\n", " ").replace("\r", " ") + "`"


def _failed(node: dict) -> bool:
    """Identify nodes whose evaluation reported failure."""
    return bool(node.get("success") is False or node.get("error") or node.get("evaluation_failure"))


def _score(value: Any) -> bool:
    """Accept valid numeric scores only."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _format_score(value: Any) -> str:
    """Display a numeric score compactly."""
    return f"{value:.10g}" if _score(value) else "—"
