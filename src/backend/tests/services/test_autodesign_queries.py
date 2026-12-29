"""Exercise task-scoped projections against isolated run files, SQL events and input objects."""

import json

import pytest
from fastapi import HTTPException

from app import models
from app.services import autodesign_results as results
from app.services import autodesign_service as design
from app.services.autodesign_analysis import queries
from tests.services.test_autodesign_results import RUN, _candidate
from tests.services.test_autodesign_results import run as run
from tests.services.test_autodesign_service import config as config
from tests.services.test_autodesign_service import entries as entries
from tests.services.test_autodesign_service import environment as environment
from tests.services.test_autodesign_service import make_task as make_task
from tests.services.test_autodesign_service import runtime_root, write_file


def _checkpoint(generation):
    """Repeat the global population under individual islands, as in the IGA writer."""
    members = [_candidate(f"member-{i}", i * 2) for i in range(15)]
    return {
        "generation": generation,
        "population": members,
        "best_individual": members[-1],
        "history": [{"generation": i, "best_score": i, "prompt": "private"} for i in range(generation + 1)],
        "metadata": {
            "migration_events": 3,
            "islands": [
                {
                    "island_id": i,
                    "population": members[5 * i : 5 * (i + 1)],
                    "best_score_seen": 2 * (5 * i + 4),
                    "stagnation_generations": i,
                    "island_config": {"api_key": "private"},
                }
                for i in range(3)
            ],
            "state_tracker": {"total_evaluations": 147, "config": {"secret_key": "private"}},
        },
    }


def test_checkpoint_summary_and_candidate_evidence(run, environment, monkeypatch):
    """Read a large checkpoint once, never materialize a draft, and cite actual array positions."""
    monkeypatch.setattr(design, "_ensure_draft", lambda *_args: pytest.fail("unexpected draft mutation"))
    snapshot = _checkpoint(8)
    snapshot["population"][2]["code_artifacts"] = [{"content": "private" * 130000}]
    checkpoint = write_file(run.root, f"{RUN}/checkpoints/iga_checkpoint_gen_8_deadbeef.json", json.dumps(snapshot))
    original = checkpoint.read_bytes()
    inputs = dict(environment.storage.files)
    reads = []
    reader = results._read_local

    def read(root, path, *args):
        if path.endswith(checkpoint.name):
            reads.append(path)
        return reader(root, path, *args)

    monkeypatch.setattr(results, "_read_local", read)
    data = queries.dataset(*run.args)
    report = queries.summary(data)
    assert len(reads) == 1
    assert report["total"] == 147 and report["successful"] == 15
    assert report["best"]["id"] == "member-14" and report["best"]["score"] == 28
    assert report["generation"] == 8 and report["migrations"] == 3
    assert report["partial"] and report["best_origin"] == "checkpoint"
    assert report["studio_revision"]
    assert data["islands"][2]["candidate_ids"] == [f"member-{i}" for i in range(10, 15)]
    assert len(data["candidates"]) == 15
    assert len(report["history"]) == 9 and len(report["islands"]) == 3
    assert "private" not in json.dumps(data, allow_nan=False)
    assert len(json.dumps(report, allow_nan=False)) <= 6000
    assert "config" not in data and "family" not in data
    assert inputs == environment.storage.files and checkpoint.read_bytes() == original
    assert not run.db.dirty and not run.db.new and not run.db.deleted

    row = queries.query(data, section="candidates", candidate_id="member-2", metric="total_weight")["items"][0]
    assert row["metrics"] == {"total_weight": 2}
    assert row["evidence"]["field"] == "population.2"
    for ref in (row["evidence"], data["history"][0]["evidence"], data["islands"][2]["evidence"]):
        assert results.verified_evidence(*run.args, ref) == ref
    for field in ("history.9", "population.-1", "population.00", "metadata.islands.3", "history.0.__class__"):
        with pytest.raises(HTTPException) as error:
            results.verified_evidence(*run.args, {**row["evidence"], "field": field})
        assert error.value.status_code == 422
    checkpoint.write_text("{}", encoding="utf-8")
    with pytest.raises(HTTPException) as conflict:
        results.verified_evidence(*run.args, row["evidence"])
    assert conflict.value.status_code == 409


def test_checkpoint_precedence_partial_and_links(run):
    """Prefer measured exports and the freshest readable history despite malformed or linked files."""
    write_file(run.root, f"{RUN}/best/metadata.json", json.dumps(_candidate("export", 7)))
    write_file(run.root, f"{RUN}/generated/old.json", json.dumps(_candidate("member-8", 32)))
    folder = f"{RUN}/checkpoints"
    write_file(run.root, f"{folder}/dyca_checkpoint_gen_9_abc.json", json.dumps(_checkpoint(9)))
    write_file(run.root, f"{folder}/dyca_checkpoint_gen_13_abc.json", json.dumps(_checkpoint(13)))
    write_file(run.root, f"{folder}/dyca_checkpoint_gen_15_abc.json", "{")
    external = write_file(run.root.parent, "external", json.dumps(_checkpoint(18)))
    (run.root / folder / "linked.json").symlink_to(external)
    data = queries.dataset(*run.args)
    assert data["partial"] and data["best_id"] == "export" and data["best_origin"] == "export"
    assert [r["generation"] for r in data["checkpoints"]] == [13, 9]
    assert [r["generation"] for r in data["history"]] == list(range(14))
    assert len(data["candidates"]) == 16
    row = queries.query(data, section="candidates", candidate_id="member-8")["items"][0]
    assert row["score"] == 32 and row["evidence"]["candidate_id"] == "member-8"


def test_summary_does_not_download_the_input_package(run, environment, monkeypatch):
    """Inspect the literal evaluator declarations without fetching datasets or executing source."""
    downloads = []
    read = environment.storage.download

    def tracked(key):
        downloads.append(key)
        return read(key)

    monkeypatch.setattr(environment.storage, "download", tracked)
    data = queries.dataset(*run.args, verify_basis=False)
    assert data["basis"] is None
    assert data["directions"]["total_value"] == "max"
    assert downloads == [f"{run.task.input_data_path}/knapsack/knapsack_evaluator.py"]


def test_generic_history_fallback_and_bounds(run):
    """Support state history and non-island checkpoints, keeping original JSON references."""
    state = {"metrics_history": [{"generation": 4, "average_score": 1, "timing": {"private": 0}}]}
    write_file(run.root, f"{RUN}/state/evolution_state.json", json.dumps(state))
    first = queries.dataset(*run.args)
    assert first["generation"] == 4
    assert first["history"][0]["evidence"]["field"] == "metrics_history.0"
    assert "timing" not in first["history"][0]
    history = [{"generation": i, "average_score": i, "pool_size": 6} for i in range(1100)]
    write_file(run.root, "mcts_ahd_1099.json", json.dumps({"generation": 1099, "population": [], "history": history}))
    data = queries.dataset(*run.args)
    assert data["partial"] and len(data["history"]) == 1000
    assert data["history"][0]["evidence"]["field"] == "history.100"
    assert queries.query(data, section="history", generation=201)["items"][0]["pool_size"] == 6
    page = queries.query(data, section="history", limit=100)
    assert len(json.dumps(page)) <= 12000 and page["next_offset"] == len(page["items"]) < 100
    assert page["total"] == 1000 and page["truncated"]
    second = queries.query(data, section="history", offset=page["next_offset"])
    assert second["items"][0]["generation"] == page["items"][-1]["generation"] + 1
    assert queries.summary(data)["truncated"]


def test_authorization_and_unstarted_child(run, environment, make_task):
    """Refuse foreign owners and unrelated versions, and ignore inherited child results."""
    project = run.db.get(models.Project, run.task.project_id)
    child = make_task(project=project, parent=run.task)
    child.status = models.TaskStatus.UNINITIALIZED
    run.db.commit()
    write_file(runtime_root(environment, child), "eoh_2.json", json.dumps(_checkpoint(2)))
    data = queries.dataset(*run.args[:3], child.id)
    assert not data["candidates"] and not data["history"] and not data["checkpoints"]
    assert data["best_id"] is None and "studio_revision" not in data
    with pytest.raises(HTTPException):
        queries.dataset(*run.args[:3], make_task(project=project).id)
    with pytest.raises(HTTPException):
        queries.dataset(run.db, environment.other, run.session.workspace_id, child.id)


def test_invalid_queries_and_overlarge_rows(run):
    """Restrict sections and filters and always return a usable continuation point."""
    row = _candidate("huge", 0)
    row["parent_ids"] = ["x" * 127] * 32
    row["evaluation"]["metrics"] = {f"metric{i:02d}" + "m" * 118: i for i in range(64)}
    write_file(run.root, f"{RUN}/best/metadata.json", json.dumps(row))
    data = queries.dataset(*run.args)
    assert len(json.dumps(queries.summary(data))) <= 6000
    page = queries.query(data, section="candidates")
    assert page["items"][0]["id"] == "huge" and page["items"][0]["score"] == 0
    assert len(json.dumps(page)) <= 12000 and page["truncated"]
    for filters in (
        {"section": "config"},
        {"section": "candidates", "limit": True},
        {"section": "history", "metric": "a"},
        {"section": "logs", "offset": -1},
        {"section": "failures", "generation": 3},
    ):
        with pytest.raises(HTTPException) as exc:
            queries.query(data, **filters)
        assert exc.value.status_code == 422


def test_compare_verified_basis_and_finite_deltas(run, environment, make_task):
    """Allow comparable winner statistics only under verified inputs and active evaluation profile."""
    project = run.db.get(models.Project, run.task.project_id)
    sibling = make_task(project=project, parent=run.task)
    path = f"{RUN}/best/metadata.json"
    write_file(run.root, path, json.dumps(_candidate("a", 3)))
    write_file(runtime_root(environment, sibling), path, json.dumps(_candidate("b", 8)))
    left = queries.dataset(*run.args)
    right = queries.dataset(*run.args[:3], sibling.id)
    comparison = queries.compare(left, right)
    assert comparison["comparable"] and comparison["score_delta"] == 5
    assert comparison["metric_deltas"]["total_value"]["difference"] == 5
    assert "latency_ms" not in comparison["metric_deltas"]
    for change in ({"basis": None}, {"basis": "different"}, {"status": "running"}, {"best_origin": "checkpoint"}):
        rejected = queries.compare(left, {**right, **change})
        assert not rejected["comparable"] and "score_delta" not in rejected
