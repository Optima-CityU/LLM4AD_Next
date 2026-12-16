"""Check portable evolution evidence against native SQLite readers and private files."""

import hashlib
import json
import os
import stat
import uuid
import zlib
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from llm4ad.planner.base import Algorithm, GenerationMetadata
from sqlmodel import Session, SQLModel, create_engine, select

from app import models
from app.core import redis
from app.core.config import settings
from app.schemas.report import ReportGenerateRequest
from app.services import advisor_service, autodesign_results, report_evidence, report_service, task_service
from app.services import evolution_archive_history as history
from app.services import evolution_archive_history_records as records
from app.tasks.container_runner import _scan_generated
from app.utils.log_persist import bulk_insert_task_logs, strip_generated_code_content, task_log_to_dict

RUN = "llm4ad/run"
NOW = datetime(2026, 4, 7, 8, 30, tzinfo=UTC)
MAX_BYTES = 8 * 1024 * 1024


@pytest.fixture
def env(tmp_path, monkeypatch):
    """Use separate local owners, an in-memory database and a fresh staging area."""
    engine = create_engine("sqlite://")
    tables = (models.User, models.Project, models.Task, models.TaskLog)
    SQLModel.metadata.create_all(engine, tables=[model.__table__ for model in tables])
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(settings, "HOST_PROJECT_HOME", str(home))
    monkeypatch.setattr(settings, "DOCKER_PROJECT_HOME", str(home))
    monkeypatch.setattr(redis, "read_all_logs", lambda *args: pytest.fail("Live log lookup"))
    with Session(engine, expire_on_commit=False) as db:
        owner = models.User(email="owner@example.org", hashed_password="private")
        reader = models.User(email="reader@example.org", hashed_password="private")
        project = models.Project(user_id=owner.id, name="source")
        target = models.Project(user_id=reader.id, name="target")
        task = models.Task(
            project_id=project.id,
            name="original",
            status=models.TaskStatus.COMPLETED,
            input_args={"version_control": {"local_path": "candidate"}},
            celery_task_id="private-job",
            result_render={"chart": {"formatter": "unsafe-script"}},
        )
        db.add_all([owner, reader, project, target, task])
        db.commit()
        workspace = home / f"code_user-{owner.id}" / str(task.id)
        workspace.mkdir(parents=True)
        yield SimpleNamespace(
            db=db,
            task=task,
            owner=owner,
            reader=reader,
            home=home,
            project=target,
            root=workspace,
            run=workspace / RUN,
            archive=tmp_path / "evidence",
            tmp=tmp_path,
        )
    engine.dispose()


def _file(root: Path, name: str, data) -> Path:
    """Materialize one local test artifact without importing or executing it."""
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, bytes):
        path.write_bytes(data)
    else:
        path.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")
    return path


def _files(root: Path) -> dict[str, bytes]:
    return {path.relative_to(root).as_posix(): path.read_bytes() for path in root.rglob("*") if path.is_file()}


def _capture(env, *, results=False, events=False, logs=False, limit=MAX_BYTES):
    return history.capture_history(
        env.db,
        env.task,
        env.archive,
        results=results,
        history=events,
        logs=logs,
        limit=limit,
    )


def test_large_log_filter_bounds_uninterrupted_matching(monkeypatch):
    """A single regex over an entire log can block the worker's heartbeat."""
    spans = []

    class ObservedPattern:
        def __init__(self, pattern):
            self.pattern = pattern

        def finditer(self, value):
            spans.append(len(value))
            return self.pattern.finditer(value)

        def sub(self, replacement, value):
            spans.append(len(value))
            return self.pattern.sub(replacement, value)

    for name in ("_ASSIGNMENT", "_PRIVATE"):
        monkeypatch.setattr(records, name, ObservedPattern(getattr(records, name)))
    line = "candidate=1; distance=42; iteration complete\n"
    part = line * 1800 + "token=private-test\r\nhttps://private.test/endpoint\n"
    assert records.public_text(part * 8) == (line * 1800 + "[redacted]\r\n[redacted]\n") * 8
    assert max(spans) <= 128 * 1024


@pytest.mark.parametrize("offset", [-6, -1, 1])
def test_filter_never_splits_credentials_or_multiline_markup(offset):
    """Preserve safe text on either side of secrets at a block boundary."""
    prefix = "a\n" * 32760 + " " * (16 + offset)
    suffix = "\r\nnext record 二\n"
    for secret in (
        "Api_Key = hidden",
        "sEssion_ID: private",
        "bAsİc no-copy",
        "sk-xxxxxx",
        "abc@example.test",
        "b575a1c0-14e4-4d79-a986-7296c1652f4c",
        "/home/researcher/work",
        "redis://private.test",
    ):
        assert records.public_text(prefix + secret + suffix) == prefix + "[redacted]" + suffix
    for unsafe in ("auth_token: |\nvalue", "< \nscript>", "javascript \n:", "data:\ntext/html"):
        assert records.public_text(prefix + unsafe + suffix) == "[redacted]"


def _destination(env):
    """Allocate the same new identity and staging path as the outer importer."""
    task = models.Task(project_id=env.project.id, name="copy", input_args={"keep": True})
    env.db.add(task)
    env.db.flush()
    workspace = env.home / f"code_user-{env.reader.id}" / str(task.id)
    workspace.mkdir(parents=True)
    return task, workspace


def _restore(env, *, meaningful=True):
    before = _files(env.archive)
    history.validate_history(env.archive)
    task, workspace = _destination(env)
    assert history.restore_history(env.db, task, env.archive, workspace) is meaningful
    assert env.db.in_transaction()
    assert task.status == models.TaskStatus.UNINITIALIZED
    assert task.input_args == {"keep": True}
    assert not task.celery_task_id and not task.result_render
    assert _files(env.archive) == before
    env.db.flush()
    return task, workspace


def _log(env, kind, data=None, *, at=0, **kwargs):
    return models.TaskLog(task_id=env.task.id, type=kind, timestamp=NOW + timedelta(seconds=at), data=data, **kwargs)


def _candidate(key, score, **kwargs):
    return {
        "id": key,
        "generation": 2,
        "name": f"Candidate {key}",
        "island_id": 1,
        "evaluation": {"score": score, "metrics": {"cost": 42}},
        "description": "Uses a shorter route",
        **kwargs,
    }


def _report():
    return {
        "tech_change": {
            "status": "completed",
            "content": "## Evidence\nGain of 3",
            "created_at": NOW.isoformat(),
            "updated_at": NOW.isoformat(),
            "params": {"report_type": "tech_change", "language": "en", "provider_id": "private-provider"},
            "generation_id": "private-request",
            "sections": {"0": "private-context"},
        }
    }


def test_real_round_trip_retains_native_measurements_reports_code_and_fresh_identity(env):
    """Exercise the platform chart, comparison, report and AutoDesign readers after a cross-owner transfer."""
    first = _candidate("first", 0, generation=0)
    best = _candidate(
        "winner",
        12.25,
        parent_ids=["migrant"],
        worktree={"path": "/home/private-user/run"},
        custom_metadata={
            "evaluation_result": {
                "monitor_metrics": {"latency": 5},
                "metadata": {"num_instances": 1, "gateway_id": "private-location"},
            },
        },
        generation_meta={
            "operator": "mutate",
            "change_description": "Shorter route",
            "prompt_template": "private-prompt",
        },
    )
    state = {
        "state": "completed",
        "total_evaluations": 3,
        "start_time": 8,
        "end_time": 22.5,
        "metrics_history": [{"generation": 2, "best_score": 12.25}],
        "config": {"password": "private-state"},
        "metadata": {"url": "private-service"},
    }
    marker = env.tmp / "must-not-exist"
    source = f"open({str(marker)!r}, 'w').close()\n"
    generated = dict(best, code_artifacts=[{"file_path": "solver.py", "content": source, "language": "python"}])
    _file(env.run, "best/code/src/solver.py", source).chmod(0o755)
    _file(env.run, "best/pareto/0/code/solve.cpp", "int solve() { return 1; }\n")
    _file(env.run, "best/metadata.json", best)
    _file(env.run, "best/pareto/0/metadata.json", first)
    _file(env.run, "best/summary.txt", "Best id: winner\nBest score: 12.25\n")
    _file(env.run, "generated/gen_2_winner.json", generated)
    _file(env.run, "generated/gen_2_winner.md", "# Route\n\nShorter paths\n")
    _file(env.run, "generated/file_only.json", _candidate("file_only", 5))
    _file(env.run, "state/evolution_state.json", state)
    _file(env.root, ".final_state.json", state)
    _file(env.run, "logs/run.log", "ERROR check timings\n")
    example = _log(env, "generated", {"file_name": "gen_2_winner.json", "data": best}, at=3)
    env.task.reports = _report()
    env.db.add_all(
        [
            _log(env, "generated", {"data": first}),
            _log(env, "migration", {"migrants": [{"id": "migrant", "source_id": "first"}], "generation": 1}, at=1),
            _log(env, "generated", {"file_name": "gen_2_winner.json", "data": dict(best, evaluation=None)}, at=2),
            example,
            _log(
                env,
                "island_diversity_metrics",
                {
                    "generation": 2,
                    "lineage_coverage": 0.5,
                    "profiles": {"1": {"position": 0.7, "independent_exploration": True}},
                },
                at=4,
            ),
            _log(env, "final_state", {"data": state}, at=5),
            _log(env, "print", {"stream": "stdout"}, message="Checking result", level="INFO", at=6),
        ]
    )
    env.db.commit()
    original = _files(env.root)
    assert _capture(env, results=True, events=True, logs=True) == ["missing_git"]
    assert not env.db.new and not env.db.dirty and not env.db.deleted
    assert _files(env.root) == original
    raw = b"\n".join(_files(env.archive).values())
    for excluded in ("private-", "unsafe-script", str(env.owner.id), str(env.task.id), str(example.id)):
        assert excluded.encode() not in raw
    task, workspace = _restore(env)
    task.status = models.TaskStatus.COMPLETED
    env.db.flush()
    expected = _files(workspace)
    assert expected[f"{RUN}/best/code/src/solver.py"] == source.encode()
    assert expected[f"{RUN}/best/pareto/0/code/solve.cpp"] == b"int solve() { return 1; }\n"
    assert not (workspace / RUN / "best/code/src/solver.py").stat().st_mode & stat.S_IXUSR
    assert json.loads(expected[".final_state.json"])["total_evaluations"] == 3
    assert json.loads(expected[f"{RUN}/generated/gen_2_winner.json"])["code_artifacts"][0]["content"] == source
    stats = task_service.get_task_stats(env.db, task.id, env.reader)
    assert (stats.solution_count, stats.max_score, stats.avg_score) == (3, 12.25, 5.75)
    logs = task_service.get_task_logs(env.db, task.id, env.reader, limit=0, log_type=["generated", "migration"])
    assert logs.source == "db"
    assert len(logs.entries) == 4
    assert next(item for item in logs.entries if item["type"] == "migration")["migrants"][0]["source_id"] == "first"
    winner = next(item for item in logs.entries if item.get("data", {}).get("id") == "winner")
    assert winner["data"]["parent_ids"] == ["migrant"] and winner["file_name"] == "gen_2_winner.json"
    saved = report_service.get_report(env.db, task.id, env.reader, "tech_change").report
    assert saved.content == _report()["tech_change"]["content"] and saved.params == {
        "language": "en",
        "report_type": "tech_change",
    }
    rows = env.db.exec(select(models.TaskLog).where(models.TaskLog.task_id == task.id)).all()
    assert len(rows) == 7 and example.id not in {row.id for row in rows}
    assert next(row for row in rows if row.type == "print").message == "Checking result"
    report = report_evidence.collect_report_evidence(
        [task_log_to_dict(row) for row in rows],
        ReportGenerateRequest(report_type="node_comparison", node_ids=["winner", "first"]),
        workspace,
    )
    assert [node["score"] for node in report.nodes] == [12.25, 0]
    assert report.nodes[0]["operator"] == "mutate"
    design = autodesign_results._Run(workspace).collect(env.db, task)
    assert design["has_best_code"] and design["best_id"] == "winner"
    assert design["duration_seconds"] == 14.5 and design["total"] == 3
    assert next(row for row in design["candidates"] if row["id"] == "first")["pareto"]
    assert not marker.exists()
    restored_id = task.id
    env.db.rollback()
    assert env.db.get(models.Task, restored_id) is None
    assert not env.db.exec(select(models.TaskLog).where(models.TaskLog.task_id == restored_id)).all()
    assert env.db.get(models.TaskLog, example.id).task_id == env.task.id


@pytest.mark.parametrize(
    "results,events,logs", [(False, False, False), (True, False, False), (False, True, False), (False, False, True)]
)
def test_independent_groups_and_status_eligibility(env, results, events, logs):
    """Keep diagnostics opt-in and never turn a raw log or Git ref into a completed version."""
    _file(env.run, "best/code/solver.py", "pass\n")
    _file(env.run, "state/evolution_state.json", {"total_evaluations": 3, "global_best_score": 7.0})
    _file(env.run, "logs/output.log", "done")
    env.task.reports = _report()
    env.db.add_all(
        [
            _log(env, "generated", {"data": _candidate("one", 4)}),
            _log(env, "log", message="raw message"),
            _log(env, "local_memory_injected", {"secret": "private-memory"}),
        ]
    )
    env.db.commit()
    warnings = _capture(env, results=results, events=events, logs=logs)
    assert warnings == (["missing_git"] if logs else [])
    roots = {item.name for item in env.archive.iterdir()}
    assert roots == {key for key, enabled in (("results", results), ("history", events), ("logs", logs)) if enabled}
    task, workspace = _restore(env, meaningful=results or events)
    assert bool(task.reports) == results
    assert (workspace / RUN / "best/code/solver.py").is_file() == results
    assert (workspace / RUN / "logs/output.log").is_file() == logs
    assert (workspace / RUN / "state/evolution_state.json").is_file() == events
    kinds = env.db.exec(select(models.TaskLog.type).where(models.TaskLog.task_id == task.id)).all()
    assert set(kinds) == {key for key, enabled in (("generated", events), ("log", logs)) if enabled}


@pytest.mark.parametrize("status", ["pending", "running", "uninitialized"])
def test_skip_unfinished_versions_with_inherited_data(env, status):
    """Keep stale inherited logs or workspaces from activating a draft."""
    env.task.status = models.TaskStatus(status)
    env.task.reports = _report()
    env.db.add(_log(env, "generated", {"data": _candidate("old", 2)}))
    env.db.commit()
    _file(env.run, "best/code/x.py", "pass")
    assert _capture(env, results=True, events=True, logs=True) == [
        "missing_git",
        "missing_history",
        "missing_logs",
        "missing_results",
    ]
    assert not _files(env.archive)
    _restore(env, meaningful=False)


def test_worker_file_fallback_preserves_typed_events_and_removes_unstable_fields(env):
    """Recover actual saved events from a terminal worker even when SQL persistence failed."""
    env.task.status = models.TaskStatus.FAILED
    _file(
        env.root,
        ".events.jsonl",
        "\n".join(
            [
                json.dumps({"type": "generated", "file_name": "gen_1_x.json", "data": _candidate("x", 8)}),
                json.dumps({"type": "generated", "file_name": "gen_1_x.json", "data": _candidate("x", 9)}),
                json.dumps({"type": "error", "error_message": "Timed out api_key=forbidden", "traceback": "forbidden"}),
                json.dumps({"type": "local_memory_injected", "data": {"owner": "forbidden"}}),
                json.dumps({"type": "print", "message": "forbidden"}),
            ]
        ),
    )
    assert _capture(env, events=True) == []
    assert b"forbidden" not in (env.archive / "history/events.jsonl").read_bytes()
    task, _ = _restore(env)
    assert task_service.get_task_stats(env.db, task.id, env.reader).max_score == 9
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
    assert len(rows) == 2 and next(row for row in rows if row["type"] == "error")["error_message"].startswith(
        "Timed out"
    )


@pytest.mark.parametrize("persist", [False, True])
def test_scanner_visualization_companion_does_not_block_graph(env, persist):
    """Exercise Algorithm.write and the actual JSON scanner with raw behavior data."""
    node = Algorithm(
        id="tour",
        insight_type="initial",
        description="Route",
        evaluation={"score": 2.375},
        behavior_data=[{"visualizations": [{"label": "Tour", "raw_data": {"tour": [3, 1, 2]}}]}],
    )
    folder = env.run / "generated"
    node.write(folder, "evaluation", 0, 0)
    events = []
    _scan_generated(str(folder), events.append, {})
    assert [event["file_name"] for event in events] == ["island_0_gen_0_tour.json", "island_0_gen_0_tour_raw_0_0.json"]
    if persist:
        bulk_insert_task_logs(env.db, env.task.id, events)
        env.db.commit()
    else:
        _file(env.root, ".events.jsonl", "\n".join(map(json.dumps, events)))
    assert _capture(env, events=True) == ["partial_history"]
    task, workspace = _restore(env)
    assert not list(workspace.rglob("*_raw_*.json"))
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
    assert [(row["data"]["id"], row["data"]["evaluation"]["score"]) for row in rows] == [("tour", 2.375)]


def test_raw_looking_filename_does_not_hide_a_real_node_or_unrelated_invalid_entry(env):
    """A companion requires both the reserved name and the absence of a candidate ID."""
    env.db.add(_log(env, "generated", {"file_name": "tour_raw_0_0.json", "data": _candidate("tour", 0)}))
    env.db.commit()
    assert _capture(env, events=True) == ["partial_history"]
    task, _ = _restore(env)
    assert task_service.get_task_stats(env.db, task.id, env.reader).max_score == 0
    env.archive = env.tmp / "unrelated"
    env.db.add(_log(env, "generated", {"file_name": "tour_raw_notes.json", "data": {"tour": []}}))
    env.db.flush()
    with pytest.raises(ValueError, match="graph"):
        _capture(env, events=True)


def test_partial_sql_recovers_missing_worker_nodes_and_migration_links_once(env):
    """Reconcile a truncated SQL history without changing a measured node or repeating a migrant."""
    seed = _candidate("seed", 1, generation=1)
    clone = {"source_id": "seed", "id": "clone"}
    second = {"source_id": "seed", "id": "second"}
    child = _candidate("child", 3, parent_ids=["clone"])
    events = [
        {"type": "generated", "data": seed},
        {"type": "migration", "migrants": [clone, second]},
        {"type": "migration", "migrants": [clone]},
        {"type": "generated", "data": child},
        {"type": "generated", "data": _candidate("other", 5, parent_ids=["second"])},
        {"type": "final_state", "data": {"state": "completed"}},
    ]
    for i, event in enumerate(events):
        event["timestamp"] = (NOW + timedelta(seconds=i)).isoformat()
    _file(env.root, ".events.jsonl", "\n".join(map(json.dumps, events)))
    precise = _candidate("other", 5.123456789, parent_ids=["second"])
    env.db.add_all(
        [
            _log(env, "migration", {"migrants": [second]}, at=1),
            _log(env, "generated", {"data": dict(child, evaluation=None)}, at=3),
            _log(env, "generated", {"data": precise}, at=4),
            _log(env, "final_state", {"data": {"state": "completed"}}, at=5),
        ]
    )
    env.db.commit()
    assert _capture(env, events=True) == []
    task, _ = _restore(env)
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
    assert sum(row["type"] == "final_state" for row in rows) == 1
    assert [m for row in rows for m in row.get("migrants", [])] == [second, clone]
    nodes = [row["data"] for row in rows if row["type"] == "generated"]
    assert [(n["id"], n["evaluation"]["score"]) for n in nodes] == [("seed", 1), ("child", 3), ("other", 5.123456789)]
    assert nodes[1]["parent_ids"] == ["clone"]


def test_earlier_archive_repeating_a_migration_keeps_each_clone_once(env):
    """An overlapping worker batch in a saved archive may contain both old and new migrants."""
    first = {"source_id": "seed", "id": "a"}
    second = {"source_id": "seed", "id": "b"}
    batches = [
        {"type": "migration", "timestamp": NOW.isoformat(), "migrants": migrants}
        for migrants in ([first], [first, second], [second])
    ]
    _file(env.archive, "history/events.jsonl", "\n".join(map(json.dumps, batches)))
    task, _ = _restore(env)
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
    assert [row["migrants"] for row in rows] == [[first], [second]]


@pytest.mark.parametrize("backup", ["broken", "too_large", "partial", "over_budget"])
def test_optional_worker_backup_never_displaces_sql_history(env, monkeypatch, backup):
    """An unreadable or interrupted worker stream cannot invalidate a good persisted graph."""
    env.db.add(_log(env, "generated", {"data": _candidate("seed", 7)}))
    env.db.commit()
    monkeypatch.setattr(history, "_MAX_FILE", 1024)
    data = {
        "broken": '{"type":"generated","data":{}}',
        "too_large": "x" * 1025,
        "partial": '{"type":"migration","migrants":[',
        "over_budget": json.dumps({"type": "generated", "data": _candidate("other", 8, description="x" * 650)}),
    }
    _file(env.root, ".events.jsonl", data[backup])
    assert _capture(env, events=True) == ["partial_history"]
    task, _ = _restore(env)
    assert task_service.get_task_stats(env.db, task.id, env.reader).max_score == 7


def test_equal_timestamps_keep_sql_order_and_fresh_identity_across_imports(env):
    """Tie order follows the log API even when creation time has the opposite order."""
    original = [
        _log(
            env,
            "generated",
            {"data": _candidate(f"node{i}", i)},
            id=uuid.UUID(int=i + 1),
            created_time=NOW - timedelta(seconds=i),
        )
        for i in range(10)
    ]
    env.db.add_all(original)
    env.db.commit()
    assert _capture(env, events=True) == []
    ids = {row.id for row in original}
    for _ in range(2):
        task, _workspace = _restore(env)
        rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
        assert [row["data"]["id"] for row in rows] == [f"node{i}" for i in range(10)]
        assert all(datetime.fromisoformat(row["timestamp"]).replace(tzinfo=UTC) == NOW for row in rows)
        restored_ids = set(env.db.exec(select(models.TaskLog.id).where(models.TaskLog.task_id == task.id)))
        assert len(restored_ids) == 10 and ids.isdisjoint(restored_ids)
        ids.update(restored_ids)


def test_reexport_flat_generation_fallback_keeps_filename(env):
    """The chart reads generation from the original filename for flat legacy nodes."""
    env.task.archive_origin = {"has_evidence": True}
    env.db.add_all([env.task, _log(env, "generated", {"id": "seed", "file_name": "gen_9_seed.json", "score": 0})])
    env.db.commit()
    original = task_service.get_task_logs(env.db, env.task.id, env.owner, limit=0).entries
    assert original[0]["file_name"] == "gen_9_seed.json"
    assert _capture(env, events=True) == []
    task, _ = _restore(env)
    restored = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
    assert restored[0]["file_name"] == original[0]["file_name"]
    assert restored[0]["data"]["evaluation"]["score"] == 0


def test_worker_score_fills_placeholder_without_losing_sql_lineage(env):
    """A compact worker result may omit fields already available on the SQL row."""
    seed = _candidate("child", None, generation=9, parent_ids=["parent"])
    env.db.add(_log(env, "generated", {"file_name": "gen_9_child.json", "data": seed}))
    env.db.commit()
    _file(env.root, ".events.jsonl", {"type": "generated", "data": {"id": "child", "evaluation": {"score": 0}}})
    assert _capture(env, events=True) == []
    task, _ = _restore(env)
    (row,) = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
    assert row["file_name"] == "gen_9_child.json"
    assert row["data"]["evaluation"]["score"] == 0
    assert row["data"]["parent_ids"] == ["parent"]
    assert (row["data"]["island_id"], row["data"]["generation"]) == (1, 9)
    assert datetime.fromisoformat(row["timestamp"]).replace(tzinfo=UTC) == NOW


def test_prohibited_configs_links_and_identity_fields_never_travel(env):
    """Source files are admitted by owner and type rather than by a recursive workspace copy."""
    outside = _file(env.tmp, "private.py", "forbidden")
    _file(env.run, "best/code/keep.py", "pass")
    _file(env.run, "best/code/credentials.py", "forbidden")
    _file(env.run, "best/code/setup.py", "forbidden")
    _file(env.run, "best/code/.git/hooks/post-checkout", "forbidden")
    _file(env.run, "best/code/loader.js", "forbidden")
    _file(env.run, "best/code/key.py", "password='forbidden'")
    _file(env.run, "best/code/model.bin", b"\0forbidden")
    _file(env.run, "generated/charts.html", "forbidden")
    _file(env.run, "generated/nested_raw_1_1.json", _candidate("forbidden", 4))
    _file(
        env.run,
        "generated/clean.json",
        dict(
            _candidate("one", 4),
            task_id=str(env.task.id),
            api_key="forbidden",
            result_render={"js": "forbidden"},
            behavior_data=[{"raw_data": {"_saved_image_file": "../forbidden"}}],
        ),
    )
    _file(env.root, ".app_config.json", "forbidden")
    _file(
        env.run,
        "logs/worker.log",
        f"job {env.task.id}\nPUBLIC\nAuthorization: Bearer forbidden\nhttps://private.test/forbidden",
    )
    _file(env.run, "logs/.env", "forbidden")
    (env.run / "generated/leak.py").symlink_to(outside)
    (env.run / "best/code/escape").symlink_to(env.tmp, target_is_directory=True)
    os.link(outside, env.run / "logs/linked.log")
    os.mkfifo(env.run / "logs/bad.log")
    env.task.reports = {**_report(), "champion_birth": {"status": "generating", "content": "forbidden"}}
    env.db.add(
        _log(
            env,
            "print",
            {"type": "status", "timestamp": "bad", "message": "forbidden", "task_id": "forbidden"},
            message="log api_key=forbidden",
        )
    )
    env.db.commit()
    assert set(_capture(env, results=True, events=True, logs=True)) == {
        "missing_git",
        "partial_history",
        "partial_logs",
        "partial_results",
    }
    data = b"".join(_files(env.archive).values())
    assert b"PUBLIC" in data and b"forbidden" not in data and str(env.task.id).encode() not in data
    task, workspace = _restore(env)
    assert set(_files(workspace)) == {
        f"{RUN}/best/code/keep.py",
        f"{RUN}/generated/clean.json",
        f"{RUN}/logs/worker.log",
    }
    assert task.reports.keys() == {"tech_change"}
    assert outside.read_text() == "forbidden"


@pytest.mark.parametrize("level", ["task", "owner", "run"])
def test_source_ancestor_link_never_reads_another_workspace(env, level):
    """Reject redirected owner, task and descendant directory components."""
    other = env.tmp / "other"
    _file(other, f"{RUN}/best/code/other.py", "other-private")
    if level == "task":
        env.root.rmdir()
        env.root.symlink_to(other, target_is_directory=True)
    elif level == "owner":
        env.root.rmdir()
        env.root.parent.rmdir()
        other.rename(env.tmp / str(env.task.id))
        env.root.parent.symlink_to(env.tmp, target_is_directory=True)
    else:
        env.run.parent.mkdir()
        env.run.symlink_to(other / RUN, target_is_directory=True)
    assert _capture(env, results=True) == ["missing_results"]
    assert not _files(env.archive)


def test_legacy_summary_and_native_block_reports_without_bindings(env):
    """Preserve text and block recommendations without saved prompts or host paths."""
    ref = {"file_path": "solve.py", "line_start": 1, "line_end": 3}
    advice = {"block_ref": ref, "block_summary": "Compute distance", "suggestions": ["Check repeated stops"]}
    common = {"status": "completed", "params": {"provider_model": "sensitive"}, "updated_at": NOW.isoformat()}
    env.task.reports = {
        "summary": {"title": "Observed margins", "content": "Saved result"},
        "block_advise": {**common, "data": {"repo_path": "/sensitive", "results": [advice], "count": 1}},
        "block_recommend": {
            **common,
            "data": {
                "core": {**ref, "tier": "core", "advice": advice},
                "expanded": [],
                "alternatives": [],
                "discovery_raw": "sensitive",
            },
        },
    }
    env.db.commit()
    assert _capture(env, results=True) == []
    assert b"sensitive" not in (env.archive / "results/reports.json").read_bytes()
    task, _ = _restore(env)
    assert task.reports["summary"]["title"] == "Observed margins"
    recommendation = advisor_service.get_advisor_result(env.db, task.id, env.reader, "block_recommend")
    assert recommendation.data["core"]["advice"]["suggestions"] == ["Check repeated stops"]
    assert task.reports["block_advise"]["data"]["results"][0]["block_ref"] == ref


def test_generated_scores_distinguish_placeholders_native_infinity_and_measured_zero(env):
    """Never promote Algorithm.score's unevaluated zero placeholder to a measurement."""
    _file(env.run, "generated/a.json", {"id": "a", "generation": 1, "score": 0, "evaluation": None})
    _file(env.run, "generated/b.json", {"id": "b", "generation": 2, "score": 0})
    _file(env.run, "generated/c.json", _candidate("c", float("-inf"), evaluation_failure="exceeded time"))
    env.db.add(_log(env, "generated", {"id": "flat", "generation": 2, "evaluation": {"score": 42.5, "success": True}}))
    env.db.commit()
    assert _capture(env, events=True) == []
    task, workspace = _restore(env)
    stats = task_service.get_task_stats(env.db, task.id, env.reader)
    assert (stats.solution_count, stats.max_score, stats.avg_score) == (4, 42.5, 21.25)
    assert json.loads((workspace / RUN / "generated/c.json").read_bytes())["evaluation"]["score"] is None


def test_native_planner_documents_still_parse_without_private_bindings(env):
    """Check the planner's generated JSON and Markdown using a synthetic record."""
    node = Algorithm(
        insight_type="initial",
        description="Incremental scheduling",
        generation_meta=GenerationMetadata(
            operator="initial",
            llm_provider="private-provider",
            llm_model="private-model",
            agent_id="private-agent",
            prompt_template="private-prompt",
        ),
        evaluation={"score": 3.5, "metrics": {"latency": 1}},
        code_artifacts=[{"file_path": "src/solve.py", "content": "pass", "content_mode": "full"}],
    )
    _file(env.run, "generated/version.json", node.model_dump(mode="json"))
    _file(env.run, "generated/version.md", node._to_markdown("evaluation"))
    assert _capture(env, events=True) == []
    task, workspace = _restore(env)
    raw = _files(workspace)
    restored = Algorithm.model_validate_json(raw[f"{RUN}/generated/version.json"])
    assert restored.generation_meta.operator == "initial"
    assert restored.code_artifacts[0].content == "pass" and restored.evaluation.score == 3.5
    assert b"private-" not in b"".join(raw.values())
    assert b"Incremental scheduling" in raw[f"{RUN}/generated/version.md"]
    assert task_service.get_task_stats(env.db, task.id, env.reader).max_score == 3.5


@pytest.mark.parametrize("path", ["kernels/compute.glsl", "solve.py", "kernels/custom.unsupported"])
def test_generated_sql_events_survive_without_on_disk_code(env, path):
    """SQL deliberately omits artifact bodies. The graph must work even after workspace cleanup."""
    node = _candidate("child", 1.23456789, parent_ids=["seed"], code_artifacts=[{"file_path": path, "content": "pass"}])
    entry = {"type": "generated", "data": node}
    strip_generated_code_content(entry)
    assert node["code_artifacts"][0]["content"] is None
    env.db.add(_log(env, "generated", {"data": node, "file_name": "gen_2_child.json"}))
    env.db.commit()
    assert _capture(env, events=True) == []
    task, _ = _restore(env)
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0, log_type=["generated"]).entries
    assert len(rows) == 1
    item = rows[0]
    assert "code_artifacts" not in item["data"]
    assert (item["data"]["id"], item["data"]["parent_ids"], item["data"]["evaluation"]["score"]) == (
        "child",
        ["seed"],
        1.23456789,
    )


def test_partial_attachment_omits_only_the_attachment_and_keeps_file_only_nodes(env):
    """Retain topology from valid native records without admitting arbitrary attachments on import."""
    artifact = {"file_path": "shaders/main.glsl", "content": "void main() {}", "content_mode": "full"}
    for key, attachments in (
        ("one", [artifact, {"file_path": "../escape.py", "content": "forbidden"}]),
        ("two", [{"file_path": "main.sh", "content": "forbidden"}]),
        ("three", [{"file_path": "valid.py", "content": None}]),
    ):
        node = _candidate(key, 0, parent_ids=[] if key == "one" else ["one"], code_artifacts=attachments)
        _file(env.run, f"generated/{key}.json", node)
    assert _capture(env, events=True) == ["partial_history"]
    task, workspace = _restore(env)
    files = _files(workspace)
    assert b"forbidden" not in b"".join(files.values())
    assert json.loads(files[f"{RUN}/generated/one.json"])["code_artifacts"] == [artifact]
    for key in ("two", "three"):
        assert json.loads(files[f"{RUN}/generated/{key}.json"])["code_artifacts"] == []
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0, log_type=["generated"]).entries
    assert {r["data"]["id"]: r["data"]["parent_ids"] for r in rows} == {"one": [], "two": ["one"], "three": ["one"]}


def test_portable_source_accepts_unknown_extensions_in_all_code_locations(env):
    """Apply one policy to generated siblings, best, Pareto, and embedded artifacts."""
    names = ["kernel.未登记", "layout.v2.NEW", "input + weights", "shader.metal", "logic.zig", "Solver", "data.41"]
    content = "λ = 0.5\r\nresult = λ * sample\r\n"
    artifacts = [{"file_path": f"sub/{name}", "content": content} for name in names]
    _file(env.run, "generated/main.json", _candidate("main", 0, code_artifacts=artifacts))
    for name in names:
        _file(env.run, f"generated/{name}", content)
        _file(env.run, f"best/code/sub/{name}", content)
        _file(env.run, f"best/pareto/1/code/sub/{name}", content)
    assert _capture(env, results=True, events=True) == []
    task, workspace = _restore(env)
    stored = _files(workspace / RUN)
    original = _files(env.run)
    assert json.loads(stored.pop("generated/main.json")) == json.loads(original.pop("generated/main.json"))
    assert stored == original
    assert task_service.get_task_stats(env.db, task.id, env.reader).solution_count == 1
    assert not any(f.stat().st_mode & 0o111 for f in workspace.rglob("*") if f.is_file())


def test_optional_file_omissions_do_not_remove_generated_rows(env):
    """Only the affected attachments or changed paths should be omitted on export."""
    valid = {"file_path": "src/table.weave", "content": "f(x) = 2*x"}
    unsafe = [
        {"file_path": "src/key.pem", "content": "forbidden"},
        {"file_path": "src/blob.weave", "content": "binary\x00forbidden"},
        {"file_path": "../secret", "content": "forbidden"},
        {"file_path": "src/note.weave", "content": "<script>forbidden</script>"},
    ]
    node = _candidate(
        "case", 3.75, code_artifacts=[valid, *unsafe], changed_files=[".env", "src/table.weave", "../secret"]
    )
    _file(env.run, "generated/case.json", node)
    env.db.add(_log(env, "generated", {"data": node, "file_name": "case.json"}))
    env.db.commit()
    assert _capture(env, events=True) == ["partial_history"]
    task, workspace = _restore(env)
    stored = json.loads((workspace / RUN / "generated/case.json").read_bytes())
    assert stored["code_artifacts"] == [valid]
    assert stored["changed_files"] == ["src/table.weave"]
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0, log_type=["generated"]).entries
    assert len(rows) == 1 and rows[0]["data"]["id"] == "case"
    assert rows[0]["data"]["evaluation"]["score"] == 3.75
    assert rows[0]["data"]["changed_files"] == ["src/table.weave"]
    assert b"forbidden" not in b"".join(_files(env.archive).values())


def test_unknown_file_type_never_changes_graph_identity(env):
    """An actual generated source filename should survive without a JSON suffix."""
    name = "island_1_gen_2_special.custom"
    _file(env.run, f"generated/{name}", "compute()")
    env.db.add(_log(env, "generated", {"data": _candidate("special", 7), "file_name": name}))
    env.db.commit()
    assert _capture(env, events=True) == []
    task, workspace = _restore(env)
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0, log_type=["generated"]).entries
    assert len(rows) == 1 and rows[0]["file_name"] == name
    assert (workspace / RUN / "generated" / name).read_text() == "compute()"


@pytest.mark.parametrize("kind", ["sql", "worker"])
def test_file_reference_cannot_discard_a_valid_graph_event(env, kind):
    """Unusable optional file references never override validated node identity."""
    nodes = [_candidate("root", 0), _candidate("next", 3, parent_ids=["root"])]
    data = [
        {"file_name": name, "data": node} for node, name in zip(nodes, ["startup.sh", "../credentials"], strict=True)
    ]
    if kind == "sql":
        env.db.add_all([_log(env, "generated", item, at=i) for i, item in enumerate(data)])
        env.db.commit()
    else:
        _file(env.root, ".events.jsonl", "\n".join(json.dumps(dict(item, type="generated")) for item in data))
    assert _capture(env, events=True) == ["partial_history"]
    task, _ = _restore(env)
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0, log_type=["generated"]).entries
    assert len(rows) == 2
    assert {row["data"]["id"]: row["file_name"] for row in rows} == {
        "root": "gen_2_root.json",
        "next": "gen_2_next.json",
    }
    assert next(r for r in rows if r["data"]["id"] == "next")["data"]["parent_ids"] == ["root"]


def test_graph_keeps_latest_measured_node_when_a_later_placeholder_arrives(env):
    """Match the graph reader when notification order includes a later incomplete duplicate."""
    for i, score in enumerate((2.3, 0, None)):
        env.db.add(_log(env, "generated", {"data": _candidate("tested", score)}, at=i))
    env.db.commit()
    assert _capture(env, events=True) == []
    task, _ = _restore(env)
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0, log_type=["generated"]).entries
    assert len(rows) == 1
    assert rows[0]["data"]["evaluation"]["score"] == 0


def test_archive_does_not_silently_skip_an_invalid_graph_event(env):
    """A valid sibling cannot conceal a lost node or migration in a successful download."""
    env.db.add_all(
        [
            _log(env, "generated", {"data": _candidate("seed", 1)}),
            _log(env, "generated", {"data": _candidate("child", 2, parent_ids=["../outside"])}),
        ]
    )
    env.db.commit()
    with pytest.raises(ValueError, match="graph"):
        _capture(env, events=True)


def test_import_rejects_code_smuggled_in_a_graph_event(env):
    """No attachment may travel inside an untrusted graph event, even one that looks safe."""
    node = _candidate("child", 1, code_artifacts=[{"file_path": "main.py", "content": None}])
    _file(
        env.archive,
        "history/events.jsonl",
        {"type": "generated", "timestamp": NOW.isoformat(), "file_name": "gen_2_child.json", "data": node},
    )
    with pytest.raises(ValueError):
        history.validate_history(env.archive)


def _planner_document(key, score=None, parents=(), generation=2, island=1):
    """Use the native writer so recovery tracks its real heading and number formats."""
    node = Algorithm(
        id=key,
        name=f"Solution {key}",
        insight_type="initial",
        description="Improve coverage",
        island_id=island,
        generation=generation,
        parent_ids=list(parents),
        generation_meta=GenerationMetadata(operator="initial", llm_provider="private", llm_model="private"),
        code_artifacts=[{"file_path": "color.glsl", "content": "void main() {}", "language": "glsl"}],
    )
    if score is not None:
        node.set_evaluation_result(score)
    else:
        node.set_evaluation_failure("Timed out")
    return records.public_text(node._to_markdown("evaluation", island, generation))


@pytest.mark.parametrize("source", ["generated", "best", "document"])
def test_measured_snapshot_replaces_placeholder_once_without_losing_ancestry(env, source):
    """Use measured evidence for missing scores while preserving exact measured SQL rows."""
    filename = "island_1_gen_2_child"
    env.db.add_all(
        [
            _log(env, "generated", {"data": _candidate("seed", 1.123456789)}),
            _log(env, "generated", {"data": {"id": "child", "generation": 2, "evaluation": None}}, at=1),
        ]
    )
    env.db.commit()
    _file(env.run, "generated/island_1_gen_2_seed.md", _planner_document("seed", 1.123456789))
    _file(env.run, f"generated/{filename}.md", _planner_document("child", 0, ["seed"]))
    if source != "document":
        path = f"generated/{filename}.json" if source == "generated" else "best/metadata.json"
        _file(env.run, path, _candidate("child", 0.000000123, parent_ids=["seed"]))
    assert _capture(env, events=True, results=source == "best") == []
    task, _ = _restore(env)
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
    assert [row["data"]["id"] for row in rows] == ["seed", "child"]
    assert rows[0]["data"]["evaluation"]["score"] == 1.123456789
    assert rows[1]["data"]["evaluation"]["score"] == (0 if source == "document" else 0.000000123)
    assert rows[1]["data"]["parent_ids"] == ["seed"]
    assert datetime.fromisoformat(rows[1]["timestamp"]).replace(tzinfo=UTC) == NOW + timedelta(seconds=1)


def test_legacy_duplicate_notifications_do_not_hide_unrelated_documents(env):
    """Two updates for an existing SQL node must not suppress unrelated recovered entries."""
    env.task.archive_origin = {"has_evidence": True}
    env.db.add_all(
        [
            env.task,
            _log(env, "generated", {"data": _candidate("seed", 1.123456789)}),
            _log(env, "generated", {"data": _candidate("seed", None)}, at=1),
        ]
    )
    env.db.commit()
    _file(env.run, "generated/island_1_gen_2_seed.md", _planner_document("seed", 1.123456789))
    _file(env.run, "generated/island_1_gen_2_child.md", _planner_document("child", 2, ["seed"]))
    rows = task_service.get_task_logs(env.db, env.task.id, env.owner, limit=0, log_type=["generated"]).entries
    measured = [(row["data"]["id"], (row["data"].get("evaluation") or {}).get("score")) for row in rows]
    assert sorted((key, score) for key, score in measured if score is not None) == [("child", 2), ("seed", 1.123456789)]
    assert len(env.db.exec(select(models.TaskLog)).all()) == 2
    assert not env.db.new and not env.db.dirty


@pytest.mark.parametrize("json_snapshot", [False, True])
def test_legacy_measured_snapshot_updates_only_the_detached_placeholder(env, json_snapshot):
    """Recover a score on the original cursor row with no mutation or duplicate SQL row."""
    env.task.archive_origin = {"has_evidence": True}
    original = _log(env, "generated", {"data": _candidate("child", None)})
    env.db.add_all([env.task, original])
    env.db.commit()
    folder = env.run / "generated"
    _file(folder, "island_1_gen_2_child.md", _planner_document("child", 1.23456789, ["seed"]))
    if json_snapshot:
        _file(folder, "island_1_gen_2_child.json", _candidate("child", 1.23456789, parent_ids=["seed"]))
    rows = [original]
    assert history.legacy_graph_rows(env.db, env.task, rows) == []
    assert len(rows) == 1 and rows[0].id == original.id and rows[0].timestamp == original.timestamp
    score = 1.23456789 if json_snapshot else 1.2346
    assert rows[0].data["data"]["evaluation"]["score"] == score
    assert rows[0].data["data"]["parent_ids"] == ["seed"]
    for limit in (0, 1):
        page = task_service.get_task_logs(env.db, env.task.id, env.owner, limit=limit, log_type=["generated"])
        (entry,) = page.entries
        assert not page.has_more and entry["data"]["id"] == "child"
        assert entry["data"]["evaluation"]["score"] == score
        assert entry["data"]["parent_ids"] == ["seed"]
    stats = task_service.get_task_stats(env.db, env.task.id, env.owner)
    assert stats.solution_count == 1 and stats.max_score == stats.avg_score == score
    assert original.data["data"]["evaluation"]["score"] is None
    assert not env.db.new and not env.db.dirty


def test_earlier_import_recovers_only_missing_graph_entries_read_only(env):
    """The graph, pagination and counts must agree even if old imports only retained planner documents."""
    base = env.run / "generated"
    _file(base, "island_1_gen_2_child.md", _planner_document("child", -2.3456789, ["migrant"]))
    _file(base, "island_1_gen_2_seed.md", _planner_document("seed", 8))
    _file(base, "island_1_gen_2_failed.md", _planner_document("failed", None, ["child"]))
    env.db.add_all(
        [
            _log(env, "generated", {"data": _candidate("seed", 8.000000123), "file_name": "gen_2_seed.json"}),
            _log(env, "migration", {"migrants": [{"source_id": "seed", "id": "migrant"}]}, at=1),
        ]
    )
    env.db.commit()

    def graph(**options):
        return task_service.get_task_logs(
            env.db, env.task.id, env.owner, log_type=["generated", "migration"], **options
        )

    assert len(graph(limit=0).entries) == 2
    env.task.archive_origin = {"has_evidence": True}
    env.db.add(env.task)
    env.db.commit()
    before = _files(env.root)
    rows = graph(limit=0).entries
    assert len(rows) == 4
    data = {row["data"]["id"]: row["data"] for row in rows if row["type"] == "generated"}
    assert data["seed"]["evaluation"]["score"] == 8.000000123
    assert data["child"]["evaluation"]["score"] == -2.3457
    assert data["child"]["parent_ids"] == ["migrant"]
    assert data["child"]["island_id"] == 1 and data["child"]["generation"] == 2
    assert data["failed"]["evaluation"] is None and data["failed"]["parent_ids"] == ["child"]
    assert all("code_artifacts" not in d for d in data.values())
    page = graph(limit=2)
    assert page.has_more and page.next_cursor
    older = graph(limit=2, cursor=page.next_cursor)
    assert not older.has_more and older.entries + page.entries == rows
    assert graph(limit=0, level=["ERROR"]).entries == []
    assert graph(limit=0, message_query="test").entries == []
    assert not task_service.get_task_logs(env.db, env.task.id, env.owner, limit=0, log_type=["log"]).entries
    stats = task_service.get_task_stats(env.db, env.task.id, env.owner)
    assert stats.solution_count == 3 and stats.max_score == 8.000000123
    assert stats.avg_score == pytest.approx((8.000000123 - 2.3457) / 2)
    assert _files(env.root) == before
    assert len(env.db.exec(select(models.TaskLog)).all()) == 2
    assert not env.db.new and not env.db.dirty


def test_legacy_flat_log_and_document_nodes_share_the_chart_and_stats(env):
    """Older rows may carry the candidate directly rather than in a data envelope."""
    env.task.archive_origin = {"has_evidence": True}
    seed = _log(env, "generated", _candidate("seed", 0))
    env.db.add_all([env.task, seed])
    env.db.commit()
    base = env.run / "generated"
    _file(base, "island_1_gen_2_seed.md", _planner_document("seed", 1))
    _file(base, "island_1_gen_2_child.md", _planner_document("child", 42, ["seed"]))
    for limit in (0, 10):
        rows = task_service.get_task_logs(env.db, env.task.id, env.owner, limit=limit, log_type=["generated"]).entries
        assert len(rows) == 2
        assert {r["data"]["id"]: r["data"]["evaluation"]["score"] for r in rows} == {"seed": 0, "child": 42}
    stats = task_service.get_task_stats(env.db, env.task.id, env.owner)
    assert (stats.solution_count, stats.avg_score) == (2, 21)
    assert not env.db.dirty and "data" not in seed.data


def test_legacy_document_only_history_imports_and_reexports(env):
    """Recover old ZIPs during indexing without fabricating code or replacing precise SQL/snapshots."""
    docs = env.archive / "history/generated"
    _file(docs, "island_1_gen_2_seed.md", _planner_document("seed", 1.2345678))
    _file(docs, "island_1_gen_2_seed.json", _candidate("seed", 1.2345678))
    _file(docs, "island_1_gen_2_child.md", _planner_document("child", 0, ["seed"]))
    task, workspace = _restore(env)
    task.status = models.TaskStatus.COMPLETED
    env.db.flush()
    rows = task_service.get_task_logs(env.db, task.id, env.reader, limit=0).entries
    assert len(rows) == 2
    assert {r["data"]["id"]: r["data"]["evaluation"]["score"] for r in rows} == {"seed": 1.2345678, "child": 0}
    child = next(r for r in rows if r["data"]["id"] == "child")
    assert child["data"]["parent_ids"] == ["seed"]
    assert (workspace / RUN / "generated" / child["file_name"]).is_file()
    assert "code_artifacts" not in child["data"]
    env.task = task
    env.archive = env.tmp / "reexport"
    _capture(env, events=True)
    second, _ = _restore(env)
    assert task_service.get_task_stats(env.db, second.id, env.reader).solution_count == 2


def test_legacy_documents_require_exact_names_headers_and_safe_ancestry(env):
    """Skip unrelated documents, mismatches, linked files and invalid ancestry."""
    base = env.run / "generated"
    env.task.archive_origin = {"has_evidence": True}
    env.db.add(env.task)
    env.db.commit()
    _file(base, "island_1_gen_2_other.md", _planner_document("other_id", 5))
    _file(base, "island_1_gen_2_unrelated.md", "# Algorithm: unrelated\n\n**Score:** 2.0000")
    _file(base, "island_1_gen_2_self.md", _planner_document("self", 3, ["self"]))
    _file(base, "island_1_gen_2_left.md", _planner_document("left", 4, ["right"]))
    _file(base, "island_1_gen_2_right.md", _planner_document("right", 6, ["left"]))
    _file(base, "island_1_gen_2_bad.md", _planner_document("bad", 8, ["../outside"]))
    _file(
        base,
        "island_1_gen_2_fake.md",
        _planner_document("fake", 10).replace("**Context:** island_1", "**Context:** island_2"),
    )
    outside = _file(env.tmp, "outside.md", _planner_document("outside", 6))
    (base / "island_1_gen_2_outside.md").symlink_to(outside)
    assert not task_service.get_task_logs(env.db, env.task.id, env.owner, limit=0).entries
    assert task_service.get_task_stats(env.db, env.task.id, env.owner).solution_count == 0


def test_empty_progress_cannot_activate_terminal_status(env):
    """Only genuine history, completed state or failure evidence qualifies."""
    state = {"state": "idle", "current_generation": 0, "total_evaluations": 0}
    _file(env.run, "state/evolution_state.json", state)
    env.db.add(_log(env, "summary", {"data": state}))
    env.db.commit()
    assert _capture(env, events=True) == []
    _restore(env, meaningful=False)


def _git_commit(subject: str, parent: str = "") -> tuple[str, bytes, bytes]:
    """Create a real serialized Git commit without invoking Git."""
    parent_line = f"parent {parent}\n" if parent else ""
    actor = "Private Account <private@example.com> 1640000000 +0000"
    body = (
        f"tree {'a' * 40}\n{parent_line}author {actor}\ncommitter {actor}\n\n" f"{subject}\n\nprivate-body\n"
    ).encode()
    native = f"commit {len(body)}\0".encode() + body
    return hashlib.sha1(native, usedforsecurity=False).hexdigest(), body, native


def _one_commit_pack(root: Path, key: str, body: bytes):
    """Write a v2 SHA-1 pack and its index for one non-delta commit."""
    header = bytearray([0x10 | (len(body) & 15)])
    rest = len(body) >> 4
    while rest:
        header[-1] |= 128
        header.append(rest & 127)
        rest >>= 7
    obj = bytes(header) + zlib.compress(body)
    pack = b"PACK" + (2).to_bytes(4) + (1).to_bytes(4) + obj
    checksum = hashlib.sha1(pack, usedforsecurity=False).digest()
    path = f"objects/pack/pack-{checksum.hex()}"
    _file(root, f"{path}.pack", pack + checksum)
    fanout = b"".join(int(i >= int(key[:2], 16)).to_bytes(4) for i in range(256))
    index = (
        b"\xfftOc"
        + (2).to_bytes(4)
        + fanout
        + bytes.fromhex(key)
        + zlib.crc32(obj).to_bytes(4)
        + (12).to_bytes(4)
        + checksum
    )
    _file(root, f"{path}.idx", index + hashlib.sha1(index, usedforsecurity=False).digest())


def test_opt_in_git_reachable_packed_and_loose_dag_survives_reexport_offline(env):
    """Copy only reachable sanitized history, including a parent held in a pack."""
    repo = env.root / "candidate/.git"
    base, body, _ = _git_commit("Initial algorithm")
    head, _, loose = _git_commit("Reduce distance api_key=private-secret", base)
    _one_commit_pack(repo, base, body)
    _file(repo, f"objects/{head[:2]}/{head[2:]}", zlib.compress(loose))
    secret_id, _, secret_body = _git_commit("private-hidden")
    _file(repo, f"objects/{secret_id[:2]}/{secret_id[2:]}", zlib.compress(secret_body))
    _file(repo, "HEAD", "ref: refs/heads/main\n")
    _file(repo, "refs/heads/main", head + "\n")
    _file(repo, "packed-refs", f"{base} refs/tags/start\n{head} refs/remotes/origin/private-branch\n")
    _file(repo, "config", "[core]\n  hooksPath = private-hooks")
    _file(repo, "hooks/post-checkout", "private-hook").chmod(0o755)
    _file(repo, "objects/info/alternates", "private-objects")
    _file(
        repo,
        "logs/HEAD",
        f"{base} {head} Private Account <private@example.com> 1640000000 +0000\tcommit: private-message\n",
    )
    assert _capture(env, logs=True) == ["missing_logs"]
    git_file = env.archive / "git/candidate.json"
    raw = git_file.read_bytes()
    assert b"private" not in raw.lower() and secret_id.encode() not in raw
    evidence = json.loads(raw)
    assert evidence["refs"] == {"refs/heads/main": head, "refs/tags/start": base}
    assert [item["id"] for item in evidence["commits"]] == [head, base]
    assert evidence["commits"][0]["parents"] == [base]
    assert evidence["commits"][1]["subject"] == "Initial algorithm"
    assert evidence["transitions"] == [{"ref": None, "old": base, "new": head, "time": 1640000000}]
    task, workspace = _restore(env, meaningful=False)
    assert _files(workspace) == {"offline-git/candidate.json": raw}
    task.status = models.TaskStatus.COMPLETED
    again = env.tmp / "second"
    assert history.capture_history(env.db, task, again, results=False, history=False, logs=True, limit=MAX_BYTES) == [
        "missing_logs"
    ]
    assert _files(again) == _files(env.archive)


def test_git_never_follows_worktree_pointers_or_unbounded_blobs(env):
    """Refuse redirects, oversized compressed metadata and unrelated unreachable objects."""
    other = env.tmp / "other.git"
    identity = "a" * 40
    _file(other, "refs/heads/main", identity)
    _file(env.root, ".git", f"gitdir: {other}")
    _file(env.run, ".git/refs/heads/main", identity)
    _file(env.run, f".git/objects/{identity[:2]}/{identity[2:]}", zlib.compress(b"secret-data" * 100_000))
    assert set(_capture(env, logs=True)) == {"missing_logs", "partial_git"}
    assert set(_files(env.archive)) == {"git/run.json"}
    assert json.loads((env.archive / "git/run.json").read_bytes())["commits"] == []
    _restore(env, meaningful=False)


def test_refuse_cyclic_offline_commit_graph(env):
    """An incomplete history is allowed but the supplied part must still be a DAG."""
    a, b = "a" * 40, "b" * 40
    head = {"id": a, "tree": "1" * 40, "parents": [b], "time": 10, "subject": "Child"}
    parent = {**head, "id": b, "parents": [a]}
    _file(env.archive, "git/run.json", {"head": a, "refs": {}, "commits": [head, parent], "transitions": []})
    with pytest.raises(ValueError):
        history.validate_history(env.archive)


def test_generated_and_migrated_records_cannot_form_a_cycle(env):
    """Reject an impossible ancestry graph even across event and snapshot boundaries."""
    _file(env.run, "generated/a.json", _candidate("a", 7, parent_ids=["b"]))
    env.db.add(_log(env, "migration", {"migrants": [{"id": "b", "source_id": "a"}]}))
    env.db.commit()
    with pytest.raises(ValueError):
        _capture(env, events=True)
    with pytest.raises(ValueError):
        history.validate_history(env.archive)


def test_jsonl_log_is_passive_and_remains_parseable(env):
    """Exclude credentials and unknown envelopes without corrupting structured log lines."""
    line = {
        "type": "log",
        "level": "INFO",
        "timestamp": NOW.isoformat(),
        "message": "Finished api_key=private-value",
        "raw": {"task_id": "private-owner"},
    }
    _file(env.run, "logs/diagnostics.jsonl", json.dumps(line) + "\n")
    assert _capture(env, logs=True) == ["missing_git"]
    task, workspace = _restore(env, meaningful=False)
    raw = (workspace / RUN / "logs/diagnostics.jsonl").read_bytes()
    assert b"private-" not in raw and json.loads(raw)["message"] == "Finished [redacted]"
    assert not env.db.exec(select(models.TaskLog).where(models.TaskLog.task_id == task.id)).all()


@pytest.mark.parametrize(
    "name,body",
    [
        (
            "history/events.jsonl",
            {"type": "generated", "timestamp": NOW.isoformat(), "file_name": "../name", "data": {"id": "x"}},
        ),
        (
            "history/events.jsonl",
            {"type": "generated", "timestamp": NOW.isoformat(), "file_name": "start.sh", "data": {"id": "x"}},
        ),
        ("results/best/code/private.pem", "key"),
        ("results/best/code/weights.unknown", b"\x00\xff"),
        ("results/best/code/weights.some_future_language", "token = private"),
        ("results/best/code/weights.some_future_language", "<script>active</script>"),
        ("results/best/code/solver", b"\0binary"),
        ("results/best/code/local.pth", "import hidden"),
        ("history/generated/solver.json", {"id": "c", "changed_files": ["../elsewhere"]}),
        ("history/generated/solver.json", {"id": "c", "code_artifacts": [{"file_path": "foo.p12", "content": "key"}]}),
        (
            "history/generated/solver.json",
            {"id": "c", "code_artifacts": [{"file_path": "foo.weave", "content": "bad\x00text"}]},
        ),
        ("history/generated/tool_RAW_1_2.JSON", {"id": "fake"}),
        ("results/best/metadata.json", {"id": "../leak", "evaluation": {}}),
        ("results/best/metadata.json", {"id": "x", "evaluation": {"score": True}}),
        ("results/best/metadata.json", {"id": "x", "evaluation": {"score": "wrong"}}),
        ("results/best/metadata.json", {"id": "x", "generation": -1}),
        ("results/best/metadata.json", {"id": "x", "parent_ids": ["x"]}),
        ("results/best/metadata.json", {"id": "x", "worktree": {"path": "/tmp/elsewhere"}}),
        ("results/best/pareto/a/code/algorithm.py", "pass"),
        ("results/best/code/sitecustomize.py", "print('hello')"),
        ("results/best/code/settings.py", "pass"),
        ("results/best/code/session_tokens.py", "sensitive"),
        ("results/best/code/config.yaml", "password: test"),
        ("results/best/code/.env", "private"),
        ("results/best/code/subdir/.git/hooks/pre-commit", "bad"),
        ("results/best/code/solver.py", b"\x7fELF\0bad"),
        ("results/best/code/solver.py", "password = 'sensitive'"),
        ("results/best/code/solver.py", b"\xff"),
        ("results/best/code/PRN.py", "invalid Windows alias"),
        ("results/best/code/..\\evil.py", "ignored"),
        ("results/best/code/na\u0308me.py", "noncanonical Unicode"),
        ("results/best/code/active.html", "<script>bad()</script>"),
        ("results/reports.json", {"tech_change": {"content": "no state"}}),
        ("results/reports.json", {"summary": {"title": "bad", "content": "bad", "status": "generating"}}),
        ("results/reports.json", {"tech_change": {**_report()["tech_change"], "status": "generating"}}),
        ("results/result_render.json", {"data": "script"}),
        ("history/generated/solver.json", {"id": "c", "behavior_data": [{"_saved_image_file": "/tmp/x"}]}),
        ("history/generated/solver.json", {"id": "c", "code_artifacts": [{"file_path": "../outside.py"}]}),
        (
            "history/generated/solver.json",
            {"id": "c", "code_artifacts": [{"file_path": "shell.sh", "content": "exit"}]},
        ),
        ("history/generated/solver.json", {"id": "c", "code_artifacts": [{"file_path": "solver.py"}]}),
        ("history/generated/solver.json", {"id": "c", "code_artifacts": [{"file_path": "plot.js", "content": "bad"}]}),
        (
            "history/generated/solver.json",
            {"id": "c", "code_artifacts": [{"file_path": "requirements.txt", "content": "bad"}]},
        ),
        ("history/generated/solver.json", {"id": "c", "evaluation": {"metrics": {"auth_token": 12}}}),
        ("history/generated/solver.json", {"id": "c", "evaluation": {"metrics": {"account_id": 12}}}),
        ("history/generated/solver.json", '{"id":"first","id":"last"}'),
        ("history/generated/solver.json", '{"id":"first","evaluation":{"score":NaN}}'),
        ("history/generated/solver.json", '{"id":"first","evaluation":{"score":1e999}}'),
        ("history/generated/solver.json", '{"id":"first","evaluation":{"score":1}}{}'),
        ("history/generated/solver_raw_0_0.json", {"id": "fake"}),
        ("history/generated/chart.js", "bad"),
        ("history/generated/solver.md", "<svg onload=bad()>"),
        ("history/generated/solver.md", "<div onclick='bad()'>Text</div>"),
        ("history/state/evolution_state.json", {"config": {"api_key": "private"}}),
        ("history/state/evolution_state.json", {"total_evaluations": "1"}),
        ("history/state/evolution_state.json", "[" * 1200 + "]" * 1200),
        (
            "history/events.jsonl",
            {"type": "generated", "timestamp": NOW.isoformat(), "data": {"id": "x"}, "task_id": "other"},
        ),
        ("history/events.jsonl", {"type": "migration", "timestamp": NOW.isoformat(), "migrants": []}),
        ("history/events.jsonl", {"type": "print", "timestamp": NOW.isoformat(), "message": "wrong group"}),
        ("history/events.jsonl", {"type": "error", "timestamp": "not-a-date", "error_message": "unknown"}),
        ("logs/events.jsonl", {"type": "log", "timestamp": NOW.isoformat(), "message": "api_key=private"}),
        (
            "logs/events.jsonl",
            {"type": "log", "timestamp": NOW.isoformat(), "message": "ok", "data": {"type": "override"}},
        ),
        ("logs/files/worker.log", "token = sensitive"),
        ("logs/files/raw.jsonl", "not a structured log"),
        ("logs/files/raw.jsonl", {"message": "ok", "extra": {"token": "bad"}}),
        ("git/config", "alias"),
        ("git/candidate.json", {"head": "../other", "refs": {}, "commits": [], "transitions": []}),
        ("git/workspace.json", {"head": "1" * 40, "refs": {}, "commits": [], "transitions": [], "hooks": {}}),
        (".git/config", "bad"),
        ("results/.private", "hidden"),
        ("other/unknown.txt", "unknown"),
    ],
)
def test_reject_bad_evidence_before_any_writes(env, name, body):
    """Reject invalid members even if several valid artifacts were encountered first."""
    _file(env.archive, "results/best/code/good.py", "pass")
    _file(env.archive, name, body)
    task, workspace = _destination(env)
    before = _files(env.archive)
    with pytest.raises(ValueError):
        history.validate_history(env.archive)
    with pytest.raises(ValueError):
        history.restore_history(env.db, task, env.archive, workspace)
    assert not list(workspace.iterdir())
    assert _files(env.archive) == before
    assert not env.db.new and not env.db.dirty and not env.db.deleted


@pytest.mark.parametrize("kind", ["file", "folder", "root", "hardlink", "fifo", "casefold", "empty-unknown"])
def test_strict_path_validation_rejects_redirected_or_ambiguous_nodes(env, kind):
    """Reject links, special files and ambiguous paths even outside ZIP handling."""
    source = env.archive
    other = _file(env.tmp / "other", "a.py", "outside")
    target = source / "results/best/code/a.py"
    target.parent.mkdir(parents=True)
    if kind == "file":
        target.symlink_to(other)
    elif kind == "folder":
        (target.parent / "alias").symlink_to(other.parent, target_is_directory=True)
    elif kind == "root":
        source = env.tmp / "link"
        source.symlink_to(env.archive, target_is_directory=True)
    elif kind == "hardlink":
        os.link(other, target)
    elif kind == "fifo":
        os.mkfifo(target)
    elif kind == "casefold":
        target.write_text("pass")
        target.with_name("A.py").write_text("other")
    else:
        (source / "unknown").mkdir()
    with pytest.raises(ValueError):
        history.validate_history(source)
    assert other.read_text() == "outside"


def test_capture_budget_deadline_and_counts(env, monkeypatch):
    """Cap output bytes, visited entries and elapsed time, including excluded files."""
    _file(env.run, "best/code/solver.py", "1234567890")
    with pytest.raises(ValueError, match="limit"):
        _capture(env, results=True, limit=9)
    assert not _files(env.archive)
    with monkeypatch.context() as patch:
        patch.setattr(settings, "EVOLUTION_ARCHIVE_MAX_FILES", 1)
        with pytest.raises(ValueError, match="limit"):
            _capture(env, results=True)
    with monkeypatch.context() as patch:
        patch.setattr(history, "_MAX_SECONDS", -1)
        with pytest.raises(ValueError, match="limit"):
            _capture(env, results=True)
    assert _capture(env, results=True, limit=10) == []
    assert sum(map(len, _files(env.archive).values())) == 10


def test_atomic_limits_and_no_staging_overwrite(env, monkeypatch):
    """Validate imported size limits and require a fresh private staging area."""
    _file(env.archive, "results/best/code/solver.py", "pass")
    task, workspace = _destination(env)
    sentinel = _file(workspace, "existing", "unchanged")
    with pytest.raises(ValueError):
        history.restore_history(env.db, task, env.archive, workspace)
    assert _files(workspace) == {"existing": b"unchanged"}
    linked = env.tmp / "linked"
    linked.symlink_to(workspace, target_is_directory=True)
    with pytest.raises(ValueError):
        history.restore_history(env.db, task, env.archive, linked)
    assert sentinel.read_text() == "unchanged"
    monkeypatch.setattr(history, "_MAX_FILE", 3)
    with pytest.raises(ValueError):
        history.validate_history(env.archive)


def test_detect_replaced_artifact_before_adding_pending_rows(env, monkeypatch):
    """Only copy the bytes for which the original inspection succeeded."""
    _file(env.archive, "history/events.jsonl", {"type": "error", "timestamp": NOW.isoformat(), "message": "Timeout"})
    code = _file(env.archive, "results/best/code/solver.py", "pass")
    task, workspace = _destination(env)
    original_read = history._Reader.read

    def replace_after_first_read(reader, path):
        body = original_read(reader, path)
        if path == code:
            code.write_text("different", encoding="utf-8")
        return body

    monkeypatch.setattr(history._Reader, "read", replace_after_first_read)
    with pytest.raises(ValueError, match="changed"):
        history.restore_history(env.db, task, env.archive, workspace)
    assert not list(workspace.iterdir()) and not env.db.new and not env.db.dirty
