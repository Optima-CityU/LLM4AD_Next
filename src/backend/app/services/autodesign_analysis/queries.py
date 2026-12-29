"""Read-only projections shared by the AutoDesign analysis tools and Python jobs."""

from __future__ import annotations

import json
import re
import uuid
from itertools import islice
from pathlib import Path

from fastapi import HTTPException
from sqlmodel import Session

from app import models
from app.services import autodesign_results as results
from app.services import autodesign_service as design
from app.services import autodesign_studio

from . import population as stats

SECTIONS = ("candidates", "history", "islands", "failures", "logs", "checkpoints")
_GENERATION = re.compile(
    r"(?:iga_checkpoint_gen_|dyca_checkpoint_gen_|meoh_|reevo_|eoh_|mcts_ahd_)(\d{1,12})(?:_\w+)?\.json"
)
_TREND = ("generation", "best_score", "global_best_score", "avg_score", "average_score")
_HISTORY = (
    *_TREND,
    "worst_score",
    "total_population",
    "total_evaluated",
    "total_evaluations",
    "successful_evaluations",
    "failed_evaluations",
    "duplicate_parent_rate",
    "lineage_coverage",
    "lineage_root_count",
    "inter_island_code_similarity",
    "n_clusters",
    "current_ari",
    "population_size",
    "total_algorithms",
    "samples",
    "hv",
    "archive_size",
    "tree_nodes",
    "pool_size",
)
_ISLAND = ("island_id", "current_generation", "best_score_seen", "stagnation_generations", "last_migration_generation")
_MAX_HISTORY = 1000
_MAX_ISLANDS = 128
_MAX_CHECKPOINTS = 64


def _integer(value: object) -> int | None:
    return value if type(value) is int and 0 <= value < 2**53 else None


def _numeric(record: dict, fields: tuple[str, ...]) -> dict:
    """Keep only finite measurements declared by the checkpoint producers."""
    return {k: record[k] for k in fields if results._number(record.get(k)) is not None}


def _pick(record: dict, *fields: str) -> dict:
    return {field: record[field] for field in fields if field in record}


def _length(record: object) -> int:
    return len(json.dumps(record, ensure_ascii=False, allow_nan=False))


class AnalysisRun(results._Run):
    """Supplement exported results with the newest observed checkpoint and bounded trends."""

    def __init__(self, root: Path, *, with_population: bool = False, checkpoint_winner: bool = True):
        super().__init__(root, candidate_limit=stats.MAX_MEMBERS if with_population else None)
        self.with_population = with_population
        self.checkpoint_winner = checkpoint_winner
        self.checkpoint_partial = False
        self.distribution: dict | None = None
        self.checkpoints: list[dict] = []
        self.history: list[dict] = []
        self.islands: list[dict] = []
        self.migrations: int | None = None
        self.best_from_checkpoint = False

    def _latest(self) -> dict | None:
        """Prioritize high generations under a separate bounded checkpoint read budget."""
        reader = results._Run(self.root)
        paths = []
        for directory in (f"{results._RUN}/checkpoints", "checkpoints", results._RUN, ""):
            for name, kind in reader._entries(directory, 1024):
                match = _GENERATION.fullmatch(name)
                if not name.endswith(".json") or (not match and not directory.endswith("checkpoints")):
                    continue
                path = f"{directory}/{name}" if directory else name
                if kind != "file" or not results._safe_path(path):
                    reader.partial = True
                    continue
                paths.append((int(match[1]) if match else -1, path))

        latest = None
        newest = (-1, 0)
        if len(paths) > _MAX_CHECKPOINTS:
            reader.partial = True
        for _, path in sorted(paths, reverse=True)[:_MAX_CHECKPOINTS]:
            read = reader._read(path)
            if not read:
                reader.partial = True
                continue
            text, source = read
            try:
                record = results._mapping(json.loads(text))
            except (ValueError, RecursionError):
                reader.partial = True
                continue
            generation = _integer(record.get("generation"))
            if generation is None or not isinstance(record.get("population"), list):
                reader.partial = True
                continue
            timestamp = results._number(record.get("timestamp"))
            self.checkpoints.append(
                {
                    "path": path,
                    "revision": source["revision"],
                    "generation": generation,
                    "timestamp": timestamp,
                    "evidence": source,
                }
            )
            if (generation, timestamp or 0) > newest:
                newest, latest = (generation, timestamp or 0), record
        self.checkpoints.sort(key=lambda row: (row["generation"], row["timestamp"] or 0), reverse=True)
        self.checkpoint_partial = reader.partial
        self.partial |= reader.partial
        return latest

    def _history(self, rows: list, source: dict, field: str) -> None:
        """Retain original indices so a finding can refer to the verified JSON array item."""
        start = max(0, len(rows) - _MAX_HISTORY)
        self.partial |= start > 0
        for index, row in enumerate(rows[start:], start):
            if not isinstance(row, dict) or _integer(row.get("generation")) is None:
                self.partial = True
                continue
            self.history.append({**_numeric(row, _HISTORY), "evidence": {**source, "field": f"{field}.{index}"}})

    def _member(self, record: object, evidence: dict) -> str | None:
        """A checkpoint identifies a nested record by field, never by a top-level candidate ID."""
        row = results._mapping(record)
        if not results._label(row.get("id")):
            self.partial = True
            return None
        key = self._candidate(row)
        if key:
            self.candidates[key].setdefault("evidence", evidence)
        return key

    def _files(self) -> None:
        super()._files()
        checkpoint = self._latest()
        if checkpoint:
            source = self.checkpoints[0]["evidence"]
            metadata = results._mapping(checkpoint.get("metadata"))
            state = results._mapping(metadata.get("state_tracker"))
            self._state(state)
            self.migrations = _integer(metadata.get("migration_events"))
            history = checkpoint.get("history")
            if isinstance(history, list) and history:
                self._history(history, source, "history")
            if not self.history and isinstance(state.get("metrics_history"), list):
                self._history(state["metrics_history"], source, "metadata.state_tracker.metrics_history")

            if self.with_population:
                self.distribution = stats.checkpoint(self.root, checkpoint, partial=self.checkpoint_partial)

            if self.checkpoint_winner and not self.best_id and checkpoint.get("best_individual") is not None:
                leader = results._mapping(checkpoint["best_individual"])
                # Reserve a candidate slot even when the generated-file budget was exhausted.
                if results._label(leader.get("id")):
                    self.best_id = leader["id"]
                key = self._member(leader, {**source, "field": "best_individual"})
                if key and self.candidates[key]["score"] is not None:
                    self.best_evidence = self.candidates[key]["evidence"]
                    self.best_from_checkpoint = True
                else:
                    self.best_id = None
                # The checkpoint may predate later evaluations or a failed export.
                self.partial = True

            population = checkpoint["population"]
            self.partial |= len(population) > self.candidate_limit
            for i, row in enumerate(population[: self.candidate_limit]):
                self._member(row, {**source, "field": f"population.{i}"})

            islands = metadata.get("islands", [])
            if not isinstance(islands, list):
                self.partial = True
                islands = []
            self.partial |= len(islands) > _MAX_ISLANDS
            for i, island in enumerate(islands[:_MAX_ISLANDS]):
                if not isinstance(island, dict) or not isinstance(island.get("population"), list):
                    self.partial = True
                    continue
                members = island["population"]
                self.partial |= len(members) > results._MAX_CANDIDATES
                ids = []
                field = f"metadata.islands.{i}"
                for j, row in enumerate(members[: results._MAX_CANDIDATES]):
                    key = self._member(row, {**source, "field": f"{field}.population.{j}"})
                    if key:
                        ids.append(key)
                self.islands.append(
                    {
                        **_numeric(island, _ISLAND),
                        "generation": checkpoint["generation"],
                        "population_size": len(members),
                        "candidate_ids": ids,
                        "evidence": {**source, "field": field},
                    }
                )
        if not self.history and self.saved_history:
            self._history(*self.saved_history, "metrics_history")

    def collect(self, db: Session, task: models.Task) -> dict:
        """Compute distributions before applying the public candidate display limit."""
        data = super().collect(db, task)
        if self.with_population:
            stats.attach(data, self.distribution)
        return data


def dataset(
    db: Session,
    user: models.User,
    workspace_id: uuid.UUID,
    task_id: uuid.UUID | None = None,
    *,
    verify_basis: bool = True,
    with_population: bool = False,
) -> dict:
    """Collect the portable analysis dataset for one authorized task version.

    Args:
        db: Database session used to resolve ownership and persisted events.
        user: Caller owning the AutoDesign workspace.
        workspace_id: Workspace restricting the accessible task family.
        task_id: Explicit version or the version bound to the conversation.
        verify_basis: Fingerprint canonical inputs for comparison. Disable for routine single-task queries.
        with_population: Include histogram data for the script SDK, outside the model-facing summaries.

    Returns:
        Sanitized result rows, provenance, checkpoint history and coverage.
    """
    session, workspace = design._owned(db, user, workspace_id)
    task = design._scoped_task(db, user, session, task_id)
    run = AnalysisRun(design._run_root(db, task), with_population=with_population)
    data = run.collect(db, task)
    results._comparison(data, task, session, run.profiles.get(run.best_id, "standard"), verify_basis=verify_basis)
    generations = (
        row["generation"]
        for rows in (run.checkpoints, run.history, data["candidates"])
        for row in rows
        if row["generation"] is not None
    )
    data.update(
        task_id=str(task.id),
        status=str(task.status),
        history=run.history,
        islands=run.islands,
        migrations=run.migrations,
        checkpoints=run.checkpoints,
        generation=max(generations, default=None),
        best_origin=("checkpoint" if run.best_from_checkpoint else "export") if data["best_id"] else None,
    )
    if session.task_id == task.id:
        data["studio_revision"] = autodesign_studio.current(workspace)[1]
    return data


def _winner(data: dict) -> dict:
    return next((row for row in data["candidates"] if row["id"] == data["best_id"] and not row["error"]), {})


def summary(data: dict) -> dict:
    """Return bounded measurements and references for routine questions.

    Args:
        data: Authorized dataset for the selected version.

    Returns:
        A compact overview with exact section sizes and explicit truncation.
    """
    result = _pick(
        data,
        "task_id",
        "status",
        "generation",
        "total",
        "successful",
        "partial",
        "duration_seconds",
        "best_id",
        "best_origin",
        "studio_revision",
        "has_best_code",
        "migrations",
    )
    result.update(counts={key: len(data[key]) for key in SECTIONS}, truncated=False)
    if data["checkpoints"]:
        result["checkpoint"] = data["checkpoints"][0]
    best = _winner(data)
    if best:
        result["best"] = _pick(best, "id", "score", "generation", "evidence")
        metrics = best["metrics"]
        names = list(islice(metrics, 6))
        result["best"]["metrics"] = _pick(metrics, *names)
        result["directions"] = _pick(data["directions"], *names)
        result["units"] = _pick(data["units"], *names)
        result["truncated"] = len(names) < len(metrics)
        if _length(result) > 5500:
            del result["best"]["metrics"], result["directions"], result["units"]
            result["truncated"] = True
    for section, rows in (
        ("failures", data["failures"][:2]),
        ("islands", [_numeric(row, (*_ISLAND, "population_size")) for row in data["islands"][:6]]),
        ("history", [_numeric(row, _TREND) for row in data["history"][-10:]]),
    ):
        result[section] = rows
        while rows and _length(result) > 5900:
            rows.pop(0 if section == "history" else -1)
        result["truncated"] |= len(rows) < len(data[section])
    for key in ("history", "islands", "logs"):
        if data[key]:
            source = data[key][-1 if key == "history" else 0]
            result.setdefault("evidence", {})[key] = source.get("evidence", source)
            if _length(result) > 6000:
                del result["evidence"][key]
                result["truncated"] = True
    return result


def query(
    data: dict,
    *,
    section: str,
    offset: int = 0,
    limit: int = 20,
    generation: int | None = None,
    candidate_id: str | None = None,
    metric: str | None = None,
) -> dict:
    """Filter an analysis section, returning a page with a continuation offset.

    Args:
        data: Authorized dataset.
        section: One of SECTIONS.
        offset: Zero-based offset after filtering.
        limit: Upper bound on rows, between 1 and 100.
        generation: Optional recorded generation.
        candidate_id: Optional candidate ID.
        metric: Optional exact raw metric to select from candidates.

    Returns:
        Rows and coverage, bounded to 12,000 serialized characters.
    """
    if section not in SECTIONS or type(offset) is not int or not 0 <= offset <= 2**53 - 1:
        raise HTTPException(422, "Invalid section or offset")
    if type(limit) is not int or not 1 <= limit <= 100:
        raise HTTPException(422, "Use a limit from 1 to 100")
    if generation is not None and (_integer(generation) is None or section in {"logs", "failures"}):
        raise HTTPException(422, "Invalid generation filter")
    for value in (candidate_id, metric):
        if value is not None and (section != "candidates" or not results._label(value)):
            raise HTTPException(422, "Candidate filters require a candidate section and a valid identifier")
    matches = [
        row
        for row in data[section]
        if (generation is None or row.get("generation") == generation)
        and (candidate_id is None or row["id"] == candidate_id)
        and (metric is None or metric in row["metrics"])
    ]
    items = []
    budget = 11500
    for row in matches[offset : offset + limit]:
        if metric is not None:
            row = {**row, "metrics": {metric: row["metrics"][metric]}}
        length = _length(row)
        if length > budget:
            if items:
                break
            row = {**_pick(row, "id", "generation", "score", "island_id", "evidence"), "truncated": True}
            items.append(row)
            break
        items.append(row)
        budget -= length + 2
    end = offset + len(items)
    return {
        "task_id": data["task_id"],
        "section": section,
        "partial": data["partial"],
        "offset": offset,
        "total": len(matches),
        "items": items,
        "next_offset": end if end < len(matches) else None,
        "truncated": end < len(matches) or any(isinstance(row, dict) and row.get("truncated") for row in items),
    }


def compare(left: dict, right: dict) -> dict:
    """Compare exported winners only under the same verified evaluation basis.

    Args:
        left: Reference task dataset.
        right: Target task dataset.

    Returns:
        Signed target-minus-reference deltas when comparable, otherwise a reason.
    """
    a, b = _winner(left), _winner(right)
    report = {
        "left": _pick(left, "task_id", "status", "best_id", "best_evidence", "partial"),
        "right": _pick(right, "task_id", "status", "best_id", "best_evidence", "partial"),
        "comparable": False,
    }
    if not left["basis"] or left["basis"] != right["basis"]:
        return {**report, "reason": "unverified_or_different_basis"}
    if any(data["status"] != "completed" or data["best_origin"] != "export" for data in (left, right)):
        return {**report, "reason": "missing_final_export"}
    if not a or not b or a["score"] is None or b["score"] is None:
        return {**report, "reason": "missing_fitness"}
    delta = results._number(b["score"] - a["score"])
    if delta is None:
        return {**report, "reason": "nonfinite_difference"}
    report.update(comparable=True, score_delta=delta, metric_deltas={}, truncated=False)
    for key in sorted(a["metrics"].keys() & b["metrics"].keys()):
        direction = left["directions"].get(key)
        unit = left["units"].get(key)
        if not direction or direction != right["directions"].get(key) or unit != right["units"].get(key):
            continue
        value = results._number(b["metrics"][key] - a["metrics"][key])
        if value is None:
            continue
        report["metric_deltas"][key] = {"difference": value, "direction": direction, "unit": unit}
        if _length(report) > 12000:
            del report["metric_deltas"][key]
            report["truncated"] = True
            break
    return report
