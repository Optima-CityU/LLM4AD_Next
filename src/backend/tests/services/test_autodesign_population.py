"""Validate AutoDesign population coverage and parity with portable analysis snapshots."""

import json
import sys

import pytest

from app.services import autodesign_results as results
from app.services.autodesign_analysis import population, queries, snapshots
from app.services.autodesign_analysis.llm4ad_analysis import Experiment
from tests.services.test_autodesign_results import RUN, _candidate, _log
from tests.services.test_autodesign_results import run as run
from tests.services.test_autodesign_service import config as config
from tests.services.test_autodesign_service import entries as entries
from tests.services.test_autodesign_service import environment as environment
from tests.services.test_autodesign_service import make_task as make_task
from tests.services.test_autodesign_service import write_file


def _checkpoint(run, generation, rows, islands=None):
    """Write a runner-shaped population with optional island copies."""
    data = {
        "generation": generation,
        "population": rows,
        "best_individual": rows[0] if rows else None,
        "metadata": {"islands": islands or []},
    }
    path = f"{RUN}/checkpoints/iga_checkpoint_gen_{generation}_test.json"
    write_file(run.root, path, json.dumps(data))


def test_population_uses_snapshot_membership_not_generated_archive(run, tmp_path):
    """Do not merge older fitness, historical winners or island copies into a newer population."""
    members = [_candidate(f"member-{i}", i) for i in range(1, 7)]
    members[0]["generation"] = 0
    members[0]["evaluation"]["metrics"].update(fitness=0, api_key=123456789)
    members[4]["evaluation"]["success"] = False
    members[5]["evaluation"] = None
    _checkpoint(run, 3, [_candidate("historical", 999)])
    _checkpoint(
        run,
        6,
        members,
        [{"island_id": 0, "population": members[:3]}, {"island_id": 7, "population": members[3:]}],
    )
    write_file(run.root, f"{RUN}/generated/stale.json", json.dumps(_candidate("member-1", 900)))
    _log(run, "generated", {"data": _candidate("past", 1000)})
    data = results.get_results(*run.args)
    assert data["best_id"] is None
    assert data["directions"]["total_weight"] == "min" and data["units"]["latency_ms"] == "ms"
    stats = data["population"]
    assert stats["source"] == "checkpoint" and stats["generation"] == 6
    assert "member-" not in json.dumps(stats) and "123456789" not in json.dumps(stats)
    metrics = {item["metric"]: item for item in stats["metrics"]}
    score = metrics[None]
    assert (score["total"], score["count"], score["missing"], score["failed"]) == (6, 4, 1, 1)
    assert (score["min"], score["q1"], score["median"], score["q3"], score["max"]) == (1, 1.75, 2.5, 3.25, 4)
    assert score["mean"] == 2.5 and score["std"] == pytest.approx(1.25**0.5)
    assert [(row["id"], row["count"]) for row in score["generations"]] == [(0, 1), (2, 3)]
    assert [(row["id"], row["mean"]) for row in score["islands"]] == [(0, 2), (7, 4)]
    assert score["islands"][1]["missing"] == score["islands"][1]["failed"] == 1
    assert [item["count"] for item in score["bins"]] == [1, 1, 2]
    assert metrics["fitness"]["bins"] == [{"low": 0, "high": 0, "count": 1}]
    assert metrics["fitness"]["std"] == 0 and metrics["fitness"]["missing"] == 4
    assert metrics["total_weight"]["bins"] == [{"low": 2, "high": 2, "count": 4}]
    assert metrics["fitness"]["islands"][1]["mean"] is None
    assert "population" not in queries.dataset(*run.args, verify_basis=False)
    root = tmp_path / "current"
    snapshots.materialize(*run.args[:3], run.task, root, [])
    experiment = Experiment(root)
    assert experiment.population() == stats
    assert "population" not in experiment.summary()


def test_candidate_fallback_aggregates_before_display_limit(run, monkeypatch):
    """Display caps must not bias candidate histograms or hide the winner."""
    monkeypatch.setattr(results, "_MAX_CANDIDATES", 3)
    write_file(run.root, f"{RUN}/best/metadata.json", json.dumps(_candidate("item-4", 4)))
    for i in range(9):
        row = {**_candidate(f"item-{i}", i), "generation": i, "island_id": i % 2}
        if i == 2:
            row["evaluation"]["metrics"]["duration_ns"] = 15
        write_file(run.root, f"{RUN}/generated/{i}.json", json.dumps(row))
    _log(run, "generated", {"data": {**_candidate("item-9", 9), "generation": 9, "island_id": 1}})
    data = results.get_results(*run.args)
    assert data["partial"] and len(data["candidates"]) == 3
    assert any(row["id"] == data["best_id"] == "item-4" for row in data["candidates"])
    assert data["units"]["duration_ns"] == "ns"
    stats = data["population"]
    assert stats["source"] == "candidates" and stats["generation"] is None
    score = stats["metrics"][0]
    assert score["count"] == sum(item["count"] for item in score["bins"]) == 10
    assert score["mean"] == 4.5 and score["median"] == 4.5
    assert score["generations"][-1]["id"] == 9
    assert [group["id"] for group in score["islands"]] == [0, 1]


def test_checkpoint_distribution_covers_all_members_and_controls_group_volume(run, monkeypatch):
    """Mark truncation of group details separately from filtering the candidate UI."""
    rows = [{**_candidate(f"m-{i}", i), "generation": i // 5} for i in range(300)]
    _checkpoint(run, 61, rows)
    data = results.get_results(*run.args)
    assert len(data["candidates"]) == results._MAX_CANDIDATES and data["partial"]
    assert data["total"] == data["successful"] == len(rows)
    stats = data["population"]
    assert not stats["partial"]
    score = stats["metrics"][0]
    assert score["total"] == score["count"] == 300 and score["mean"] == 149.5
    assert len(score["generations"]) == 60 and score["generations"][-1]["max"] == 299
    monkeypatch.setattr(population, "_MAX_GROUPS", 3)
    limited = results.get_results(*run.args)["population"]
    assert limited["partial"] and limited["metrics"][0]["count"] == 300
    assert [row["id"] for row in limited["metrics"][0]["generations"]] == [57, 58, 59]


def test_missing_failed_and_extreme_scores_never_fabricate_zero_or_infinity(run):
    """Avoid NaNs in JSON, overflow of histogram widths and empty-group zero scores."""
    assert "population" not in results.get_results(*run.args)
    rows = [
        {"id": "invalid", "score": float("nan"), "metrics": {"other": False}},
        {"id": "failed", "score": 0, "evaluation_failure": "invalid"},
        {"id": "unknown", "evaluation": None, "score": 0},
    ]
    _checkpoint(run, 1, rows)
    score = results.get_results(*run.args)["population"]["metrics"][0]
    assert score["failed"] == 1 and score["missing"] == 2 and not score["count"]
    assert not score["bins"] and score["std"] is None and score["median"] is None
    maximum = sys.float_info.max
    _checkpoint(run, 2, [_candidate("left", -maximum), _candidate("right", maximum)])
    score = results.get_results(*run.args)["population"]["metrics"][0]
    assert score["median"] == score["mean"] == 0 and score["std"] == maximum
    assert sum(item["count"] for item in score["bins"]) == 2
    json.dumps(score, allow_nan=False)
