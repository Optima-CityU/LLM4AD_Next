"""Exercise scoped read-only AutoDesign results against isolated storage and SQLite."""

import hashlib
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from sqlalchemy import delete
from sqlmodel import select

from app import models
from app.core import redis
from app.services import autodesign_results as results
from app.services import autodesign_service as design
from tests.services.test_autodesign_service import config as config
from tests.services.test_autodesign_service import entries as entries
from tests.services.test_autodesign_service import environment as environment
from tests.services.test_autodesign_service import make_task as make_task
from tests.services.test_autodesign_service import runtime_root, write_file

RUN = "llm4ad/run"


@pytest.fixture
def run(environment, make_task, monkeypatch):
    """Bind the shipped knapsack task without starting a workspace or task runner."""
    db, user = environment.db, environment.user
    task = make_task()
    db.execute(delete(models.TaskLog))
    workspace = models.PaperWorkspace(user_id=user.id, mode="autodesign", title="Results")
    session = models.AutoDesignSession(workspace_id=workspace.id, task_id=task.id, project_id=task.project_id)
    db.add_all([workspace, session])
    db.commit()
    cache = Mock()
    cache.xrevrange.return_value = []
    monkeypatch.setattr(redis, "get_sync_redis", lambda: cache)
    return SimpleNamespace(
        db=db,
        user=user,
        task=task,
        session=session,
        root=runtime_root(environment, task),
        cache=cache,
        args=(db, user, workspace.id, task.id),
    )


def _log(run, kind, data=None, **kwargs):
    """Use the runner's promoted column and nested payload format."""
    run.db.add(models.TaskLog(task_id=run.task.id, type=kind, data=data, **kwargs))
    run.db.commit()


def _candidate(name, score):
    """Return a minimal generated Algorithm record with measured raw metrics."""
    return {
        "id": name,
        "generation": 2,
        "name": f"Solution {name}",
        "parent_ids": ["seed"],
        "evaluation": {"score": score, "metrics": {"total_value": score, "total_weight": 2, "latency_ms": 4}},
    }


def test_generated_summary_pareto_and_logs(run, environment):
    """Deduplicate stored snapshots, trust exported winners and retain failed candidates."""
    original = dict(environment.storage.files)
    first = _candidate("first", 42)
    _log(run, "generated", {"file_name": "gen_2_first.json", "data": first})
    _log(run, "generated", {"data": _candidate("db-only", 98)})
    _log(run, "final_state", {"data": {"total_evaluations": 4, "start_time": 2, "end_time": 39}})
    _log(run, "log", level="ERROR", message="timeout api_key=sentinel")
    failed = {"id": "failed", "evaluation": None, "evaluation_failure": "Bad candidate auth_token=sentinel"}
    good = _candidate("actual", 51)
    write_file(run.root, f"{RUN}/generated/gen_2_first.json", json.dumps(first))
    write_file(run.root, f"{RUN}/generated/failed.json", json.dumps(failed))
    write_file(run.root, f"{RUN}/best/metadata.json", json.dumps(good))
    write_file(run.root, f"{RUN}/best/pareto/0/metadata.json", json.dumps(first))
    write_file(run.root, f"{RUN}/best/pareto/1/metadata.json", json.dumps(good))
    write_file(run.root, f"{RUN}/best/code/solver.py", "def solve(): pass")
    write_file(run.root, f"{RUN}/best/summary.txt", "Best id: actual\nTotal evaluations: 4\nDuration (s): 37.35\n")
    logfile = write_file(run.root, f"{RUN}/logs/llm4ad.log", "begin\nERROR bad candidate\n")
    before = {p: p.read_bytes() for p in run.root.rglob("*") if p.is_file()}

    result = results.get_results(*run.args)
    items = {row["id"]: row for row in result["candidates"]}
    assert len(items) == len(result["candidates"]) == result["total"] == 4
    assert result["successful"] == 3
    assert not result["partial"]
    assert result["best_id"] == "actual"
    assert result["has_best_code"]
    assert result["duration_seconds"] == 37.35
    assert result["best_evidence"]["path"] == f"{RUN}/best/metadata.json"
    assert items["actual"]["pareto"] and items["first"]["pareto"]
    assert items["first"]["parent_ids"] == ["seed"]
    assert items["first"]["score"] == 42 and items["first"]["metrics"]["total_weight"] == 2
    assert items["failed"]["score"] is None and "Bad candidate" in items["failed"]["error"]
    assert any("timeout" in failure for failure in result["failures"])
    assert any(log["path"] == str(logfile.relative_to(run.root)) for log in result["logs"])
    assert "sentinel" not in json.dumps(result, allow_nan=False)
    assert not items["db-only"].get("evidence")
    for evidence in [result["best_evidence"], *result["logs"], items["first"]["evidence"], items["failed"]["evidence"]]:
        assert results.verified_evidence(*run.args, evidence) == evidence
    assert environment.storage.files == original
    assert {p: p.read_bytes() for p in run.root.rglob("*") if p.is_file()} == before
    assert not run.db.dirty and not run.db.new and not run.db.deleted


@pytest.mark.parametrize("area", ["run", "input"])
def test_evidence_exact_original_bytes_and_stale_guard(run, area):
    """The revision is over the original bytes, even when a redacted range is displayed."""
    path = "knapsack_evaluator.py"
    write_file(run.root, path, "\ufeffone\r\napi_key=sentinel\r\nthree\r\n")
    ref = {"area": area, "path": path, "start_line": 2, "end_line": 2}
    verified = results.verified_evidence(*run.args, ref)
    db, user, workspace_id, task_id = run.args
    view = design.read_file(db, user, workspace_id, area, path, task_id, 2, 2)
    assert verified == {**ref, "revision": view.revision}
    assert "sentinel" not in str(verified)
    with pytest.raises(HTTPException) as exc:
        results.verified_evidence(*run.args, {**verified, "revision": "0" * 64})
    assert exc.value.status_code == 409


@pytest.mark.parametrize(
    "extra",
    [
        {"area": "draft"},
        {"path": "/etc/passwd"},
        {"path": "../other"},
        {"path": "bad\\name"},
        {"path": ".env"},
        {"path": ".app_config.json"},
        {"path": "file.bin"},
        {"path": "missing"},
        {"path": "link"},
        {"start_line": 0},
        {"start_line": True},
        {"end_line": 2},
        {"candidate_id": "other"},
        {"field": "evaluation.metrics.unknown"},
        {"stale": True},
        {"body": "fake"},
    ],
)
def test_invalid_evidence_is_not_a_publishable_reference(run, extra):
    """Do not attach valid file hashes to forged claims, inaccessible files or bad line ranges."""
    path = f"{RUN}/generated/item.json"
    write_file(run.root, path, json.dumps(_candidate("ok", 7)))
    for name in (".env", ".app_config.json", "bad\\name"):
        write_file(run.root, name, "hidden")
    write_file(run.root, "file.bin", "a\0b")
    (run.root / "link").symlink_to(write_file(run.root.parent, "other", "outside"))
    ref = {"area": "run", "path": path}
    with pytest.raises(HTTPException):
        results.verified_evidence(*run.args, {**ref, **extra})
    verified = results.verified_evidence(
        *run.args, {**ref, "candidate_id": "ok", "field": "evaluation.metrics.total_value"}
    )
    assert verified["field"] == "evaluation.metrics.total_value"


def test_scope_is_owner_and_family(run, environment, make_task):
    """Authorize the exact requested task before inspecting any records or inputs."""
    project = run.db.get(models.Project, run.task.project_id)
    sibling = make_task(project=project, parent=run.task)
    other_family = make_task(project=project)
    foreign = make_task(owner=environment.other)
    for user, task in ((run.user, other_family), (run.user, foreign), (environment.other, run.task)):
        args = (run.db, user, run.session.workspace_id, task.id)
        with pytest.raises(HTTPException):
            results.get_results(*args)
        with pytest.raises(HTTPException):
            results.verified_evidence(*args, {"area": "input", "path": "config.yaml"})
    assert results.get_results(*run.args[:3], sibling.id)["candidates"][0]["score"] == 42
    assert run.db.exec(select(models.TaskLog).where(models.TaskLog.task_id == run.task.id)).all() == []


def test_verified_samples_match_actual_task_and_inputs(run, environment, entries, make_task):
    """Only aggregate the exact verified candidate and the complete matching dataset."""
    hashes = {name: hashlib.sha256(data).hexdigest() for name, data in entries.items()}
    report = {
        "status": "passed",
        "source_task_id": str(run.task.id),
        "source_task_revision": design._task_source_revision(run.task),
        "files_sha256": hashes,
        "verification_scope": "baseline_in_copied_candidate_directory",
        "samples": [
            {"path": "data/sample/instance_001.json", "score": 2, "metrics": {"total_value": 2, "total_weight": 6}},
            {"path": "data/sample/instance_002.json", "score": 8, "metrics": {"total_value": 8, "total_weight": 4}},
        ],
    }
    run.session.validation_report = report
    run.db.commit()
    _log(run, "generated", {"data": _candidate("one", 8)})
    first = results.get_results(*run.args)
    assert first["baseline"]["total_value"] == 5 and first["baseline"]["total_weight"] == 5
    assert first["basis"] and first["directions"]["total_value"] == "max"
    assert first["directions"]["total_weight"] == "min"
    assert first["units"]["latency_ms"] == "ms"
    project = run.db.get(models.Project, run.task.project_id)
    sibling = make_task(project=project, parent=run.task)
    comparison = results.get_results(*run.args[:3], sibling.id)
    assert comparison["basis"] == first["basis"] and not comparison.get("baseline")
    for override in (
        {"source_task_id": str(sibling.id)},
        {"source_task_revision": "stale"},
        {"status": "failed"},
        {"samples": report["samples"][:1]},
        {"verification_scope": "offline_gateway_smoke_test"},
    ):
        run.session.validation_report = {**report, **override}
        run.db.commit()
        assert not results.get_results(*run.args).get("baseline")
    run.session.validation_report = report
    run.db.commit()
    for name in ("algorithm/solver.py", "knapsack_evaluator.py", "data/sample/instance_001.json", "config.yaml"):
        key = f"{run.task.input_data_path}/knapsack/{name}"
        environment.storage.files[key] += b"\n"
        changed = results.get_results(*run.args)
        assert changed["basis"] and changed["basis"] != first["basis"]
        assert not changed.get("baseline")
        environment.storage.files[key] = entries[name]


def test_failed_task_real_worker_payload_and_redaction(run):
    """Read the actual Celery failure envelope but suppress traceback and credential material."""
    run.task.status = models.TaskStatus.FAILED
    _log(
        run,
        "error",
        {
            "error_type": "Exception",
            "error_message": "Gateway timed out, API key: secret-value",
            "traceback": "hidden stack",
        },
    )
    _log(run, "log", level="ERROR", message="upstream Basic unsafe-credential")
    _log(run, "log", level="ERROR", message="auth failed token='unsafe-credential'")
    _log(run, "log", level="ERROR", message="source error ghp_unsafecredential")
    _log(run, "log", level="ERROR", message="backend failed at https://example.test/?sig=unsafe-credential")
    _log(run, "print", message="private model conversation")
    result = results.get_results(*run.args)
    assert result["candidates"] == [] and not result["has_best_code"]
    assert result["best_id"] is result["duration_seconds"] is None
    assert not result.get("baseline") and not result["logs"]
    assert any("Gateway timed out" in entry for entry in result["failures"])
    for secret in ("hidden stack", "private model conversation", "unsafe", "secret-value"):
        assert secret not in json.dumps(result)


def test_nonfinite_or_failed_evaluations_never_look_like_measured_zero(run):
    """Distinguish a measured zero from generated placeholders, failed scores and malformed artifacts."""
    rows = [
        {"id": "early", "score": 0, "evaluation": None},
        {"id": "failed", "evaluation": {"success": False, "score": 0, "error_message": "not feasible"}},
        {"id": "zero", "evaluation": {"score": 0, "metrics": {"latency": False, "raw": 0, "fake": float("inf")}}},
        {"id": "bad", "evaluation": {"score": float("-inf"), "metrics": {"nan": float("nan")}}},
        {"id": "boolean", "evaluation": {"score": True}},
    ]
    for row in rows:
        write_file(run.root, f"{RUN}/generated/{row['id']}.json", json.dumps(row))
    write_file(run.root, f"{RUN}/generated/broken.json", '{"id":"incomplete"')
    write_file(run.root, f"{RUN}/generated/zero_raw_0_0.json", json.dumps({"id": "not-an-algorithm"}))
    write_file(run.root, f"{RUN}/best/metadata.json", json.dumps(rows[0]))
    result = results.get_results(*run.args)
    items = {row["id"]: row for row in result["candidates"]}
    assert set(items) == {"early", "failed", "zero", "bad", "boolean"}
    assert items["zero"]["score"] == 0 and items["zero"]["metrics"] == {"raw": 0}
    assert items["failed"]["error"] == "not feasible"
    assert all(row["score"] is None for key, row in items.items() if key != "zero")
    assert result["successful"] == 1 and result["partial"] and not result.get("best_id")
    json.dumps(result, allow_nan=False)


def test_summary_only_and_final_state_duration(run):
    """Read the native text exporter when metadata is missing, never infer a winner from order."""
    write_file(
        run.root,
        f"{RUN}/best/summary.txt",
        "LLM4AD run summary\nBest score: 4.25\nBest generation: 7\nBest id: x\nTotal evaluations: 45\n",
    )
    write_file(
        run.root,
        f"{RUN}/state/evolution_state.json",
        json.dumps({"start_time": 2, "end_time": 9.5, "config": {"password": "hidden"}}),
    )
    result = results.get_results(*run.args)
    assert result["best_id"] == "x" and not result["has_best_code"]
    assert result["duration_seconds"] == 7.5 and result["total"] == 45 and result["partial"]
    assert result["candidates"][0]["score"] == 4.25
    assert result["candidates"][0]["generation"] == 7
    assert "hidden" not in json.dumps(result)
    results.verified_evidence(*run.args, result["best_evidence"])


def test_latest_redis_records_and_db_only_rows(run):
    """Use bounded live events and do not turn a provisional repeated ID into a second solution."""
    run.task.status = models.TaskStatus.RUNNING
    _log(run, "generated", {"data": _candidate("earlier", -1)})
    run.cache.xrevrange.return_value = [
        ("3-0", {"data": json.dumps({"type": "error", "error_message": "Worker failed", "traceback": "hidden"})}),
        ("2-0", {"data": json.dumps({"type": "generated", "data": _candidate("new", 2)})}),
        ("1-0", {"data": json.dumps({"type": "generated", "data": {"id": "new", "evaluation": None}})}),
    ]
    result = results.get_results(*run.args)
    assert result["partial"] and result["successful"] == 2
    assert {row["id"]: row["score"] for row in result["candidates"]} == {"earlier": -1, "new": 2}
    assert result["failures"] == ["Worker failed"]
    run.cache.xrevrange.assert_called_once()
    assert run.cache.xrevrange.call_args.args == (redis.task_logs_key(run.task.id),)
    assert 0 < run.cache.xrevrange.call_args.kwargs["count"] <= 256
    run.cache.xrevrange.side_effect = redis.redis.exceptions.ConnectionError("private host")
    assert [row["id"] for row in results.get_results(*run.args)["candidates"]] == ["earlier"]


def test_inaccessible_inputs_and_local_cap_do_not_hide_measured_winner(run, environment, monkeypatch):
    """Even an incomplete query keeps the exported best and suppresses an unverifiable comparison."""
    write_file(run.root, f"{RUN}/best/metadata.json", json.dumps(_candidate("winner", 8)))
    for i in range(7):
        write_file(run.root, f"{RUN}/generated/{i}.json", json.dumps(_candidate(str(i), i)))
    monkeypatch.setattr(results, "_MAX_CANDIDATES", 3)
    monkeypatch.setattr(environment.storage, "download", Mock(side_effect=OSError("hidden")))
    result = results.get_results(*run.args)
    assert result["partial"] and len(result["candidates"]) == 3
    assert result["best_id"] == "winner" and result["basis"] is None
    assert "hidden" not in json.dumps(result)


def test_no_large_reads_and_no_symlinked_run_or_seed(run, monkeypatch):
    """Block large and special artifacts before returning an evidence link."""
    ref = {"area": "run", "path": f"{RUN}/logs/huge.log"}
    write_file(run.root, ref["path"], "a" * (results._MAX_FILE + 1))
    with pytest.raises(HTTPException) as exc:
        results.verified_evidence(*run.args, ref)
    assert exc.value.status_code == 413
    outside = write_file(run.root.parent, "outside/solver.py", "outside")
    code = write_file(run.root, f"{RUN}/best/code/helper.py", "helper")
    (code.parent / "solver.py").symlink_to(outside)
    result = results.get_results(*run.args)
    assert not result["has_best_code"] and not result["logs"] and result["partial"]
    monkeypatch.setattr(design, "_run_root", lambda *_args: run.root.parent / "redirect")
    (run.root.parent / "redirect").symlink_to(outside.parent, target_is_directory=True)
    with pytest.raises(HTTPException):
        results.verified_evidence(*run.args, {"area": "run", "path": "solver.py"})


@pytest.mark.parametrize("mode", ["glob", "directory", "files"])
def test_comparison_rejects_missing_evaluator_dataset_and_changed_config(run, environment, mode):
    """Do not compare unknown datasets even if another task happens to have the same settings."""
    config = run.task.input_args
    data = {
        "glob": {"pattern": "data/**/*.json"},
        "directory": {"path": "data/sample"},
        "files": {"files": ["data/sample/instance_001.json"]},
    }
    evaluator = {**config["evaluator"], "dataset": {"mode": mode, **data[mode]}}
    run.task.input_args = {**config, "evaluator": evaluator}
    run.db.commit()
    basis = results.get_results(*run.args)["basis"]
    assert basis
    run.task.input_args = {**config, "evaluator": {**evaluator, "timeout": 25}}
    run.db.commit()
    assert results.get_results(*run.args)["basis"] != basis
    run.task.input_args = {**config, "evaluator": {**evaluator, "module": "missing.py:Evaluator"}}
    run.db.commit()
    assert results.get_results(*run.args)["basis"] is None
    run.task.input_args = {**config, "evaluator": evaluator}
    run.db.commit()
    environment.storage.delete_many(environment.storage.list_objects(f"{run.task.input_data_path}/knapsack/data"))
    assert results.get_results(*run.args)["basis"] is None


def test_remote_contract_and_executable_directions(run):
    """Only compare real versioned remote evaluators; respect explicitly declared unit and direction."""
    config = run.task.input_args
    metric = {"name": "quality", "type": "minimize", "unit": "dB"}
    contract = {"evaluator_id": "test", "version": "v1", "metrics": [metric]}
    for version in (None, "v1", "v2"):
        run.task.input_args = {
            **config,
            "evaluator": {"type": "remote", "contract": {**contract, "data_version": version}},
        }
        run.db.commit()
        result = results.get_results(*run.args)
        assert result["directions"]["quality"] == "min" and result["units"]["quality"] == "dB"
        if version is None:
            assert result["basis"] is None
        elif version == "v1":
            basis = result["basis"]
            assert basis
        else:
            assert result["basis"] and result["basis"] != basis
    run.task.input_args = {
        **config,
        "evaluator": {
            "type": "executable",
            "executable": "solver",
            "metric_patterns": [metric],
            "dataset": config["evaluator"]["dataset"],
        },
    }
    run.db.commit()
    assert results.get_results(*run.args)["directions"] == {"quality": "min"}


def test_streamed_input_inventory_is_scoped_and_bounded(run, environment, monkeypatch):
    """Use the same bounded object client operations as production, closing partial streams."""
    objects = environment.storage.files
    client = Mock()
    prefix = f"{run.task.input_data_path}/"
    client.list_objects_v2.return_value = {"Contents": [{"Key": key} for key in [*objects, "tasks/other/hidden"]]}
    closed = []

    def stream(key):
        try:
            yield objects[key]
        finally:
            closed.append(key)

    store = SimpleNamespace(default_bucket="test", client=client, iter_download=stream)
    monkeypatch.setattr(design, "storage", store)
    assert results.get_results(*run.args)["basis"]
    client.list_objects_v2.assert_called_once_with(Bucket="test", Prefix=prefix, MaxKeys=1000)
    assert sorted(closed) == sorted(objects)
    ref = {"area": "input", "path": "config.yaml"}
    key = prefix + "knapsack/config.yaml"
    assert results.verified_evidence(*run.args, ref)["revision"] == hashlib.sha256(objects[key]).hexdigest()
    closed.clear()
    objects[key] = b"a" * (results._MAX_FILE + 1)
    with pytest.raises(HTTPException) as exc:
        results.verified_evidence(*run.args, ref)
    assert exc.value.status_code == 413 and closed == [key]
    client.list_objects_v2.return_value["IsTruncated"] = True
    closed.clear()
    assert results.get_results(*run.args)["basis"] is None
    with pytest.raises(HTTPException):
        results.verified_evidence(*run.args, ref)
    assert not closed


def test_exact_raw_metrics_and_profile_monitor_fields(run):
    """Retain actual diagnostics without treating defaults or alternate profiles as measurements."""
    record = _candidate("profile", 6)
    record["evaluation"]["evaluation_time_ms"] = 0.0
    record["custom_metadata"] = {
        "evaluation_profile": "elite",
        "evaluation_profiles": {
            "standard": {"monitor_metrics": {"psnr_db": 8, "standard_only": 2}},
            "elite": {"monitor_metrics": {"psnr_db": 31, "total_value": 2000, "api_key": 987654}},
        },
    }
    _log(run, "generated", {"data": record})
    result = results.get_results(*run.args)
    assert result["candidates"][0]["metrics"] == {**record["evaluation"]["metrics"], "psnr_db": 31}
    assert result["units"]["psnr_db"] == "dB"
    assert "psnr_db" not in result["directions"]
    assert "987654" not in json.dumps(result)


def test_legacy_state_record_and_missing_inputs(run):
    """Read the runner's state fallback without exposing its embedded config or inventing an elapsed time."""
    run.task.input_data_path = None
    run.db.commit()
    assert results.get_results(*run.args)["duration_seconds"] is None
    write_file(
        run.root,
        ".final_state.json",
        json.dumps({"total_evaluations": 9, "start_time": 3, "end_time": 7, "config": {"api_key": "hidden"}}),
    )
    result = results.get_results(*run.args)
    assert result["duration_seconds"] == 4 and result["total"] == 9
    assert result["basis"] is None and result["partial"]
    assert "hidden" not in json.dumps(result)
    with pytest.raises(HTTPException):
        results.verified_evidence(*run.args, {"area": "run", "path": ".final_state.json"})


def test_no_evaluator_code_execution_or_invented_direction(run, environment):
    """Untrusted Python is inert, and a dynamic metric declaration stays unknown."""
    key = f"{run.task.input_data_path}/knapsack/knapsack_evaluator.py"
    marker = environment.home / "never-created"
    environment.storage.files[key] = (
        f"open({str(marker)!r}, 'w').close()\n"
        "class KnapsackEvaluator:\n"
        "    @property\n"
        "    def metrics(self):\n"
        "        return [Metric(name='total_value', type=get_direction())]\n"
    ).encode()
    _log(run, "generated", {"data": _candidate("one", 12)})
    result = results.get_results(*run.args)
    assert result["directions"] == {} and "total_value" in result["candidates"][0]["metrics"]
    assert not marker.exists()


def test_raw_visualization_companion_is_not_candidate_evidence(run):
    """A visualization payload with an incidental ID cannot substitute for the Algorithm record."""
    path = f"{RUN}/generated/gen_1_abc_raw_0_0.json"
    write_file(run.root, path, json.dumps({"id": "abc", "chart": [1, 2]}))
    with pytest.raises(HTTPException):
        results.verified_evidence(*run.args, {"area": "run", "path": path, "candidate_id": "abc"})


def test_different_profile_or_partial_instances_do_not_compare(run):
    """An elite export and an evaluation covering only part of the data are distinct experiments."""
    best = _candidate("winner", 42)
    path = f"{RUN}/best/metadata.json"
    write_file(run.root, path, json.dumps(best))
    standard = results.get_results(*run.args)["basis"]
    best["custom_metadata"] = {"evaluation_profile": "elite"}
    write_file(run.root, path, json.dumps(best))
    elite = results.get_results(*run.args)["basis"]
    assert standard and elite and standard != elite
    best["custom_metadata"] = {"evaluation_result": {"metadata": {"num_instances": 5, "successful_instances": 3}}}
    write_file(run.root, path, json.dumps(best))
    partial = results.get_results(*run.args)
    assert partial["basis"] is None and partial["partial"] and not partial.get("baseline")
    assert partial["best_id"] == "winner" and partial["candidates"][0]["score"] == 42


def test_oversized_or_malformed_logs_do_not_mask_current_valid_rows(run):
    """Respect row count limits and skip broken events individually."""
    run.task.status = models.TaskStatus.RUNNING
    run.cache.xrevrange.return_value = [
        ("3-0", {"data": "{"}),
        ("2-0", {"data": json.dumps({"type": "generated", "data": _candidate("valid", 3)})}),
    ]
    _log(run, "generated", {"data": {"id": "huge", "description": "a" * (results._MAX_LOG + 1)}})
    result = results.get_results(*run.args)
    assert result["partial"] and [row["id"] for row in result["candidates"]] == ["valid"]


def test_operate_does_not_materialize_a_draft_or_use_inherited_results(run, make_task, monkeypatch):
    """The real operation reads the chosen version and ignores copied logs on an unstarted child."""
    from app.schemas.autodesign import AutoDesignOperationRequest

    _log(run, "generated", {"data": _candidate("parent", 4)})
    project = run.db.get(models.Project, run.task.project_id)
    child = make_task(project=project, parent=run.task)
    child.status = models.TaskStatus.UNINITIALIZED
    child.celery_task_id = None
    run.db.commit()
    monkeypatch.setattr(design, "_ensure_draft", Mock(side_effect=AssertionError("must not create a draft")))
    result = design.operate(*run.args[:3], AutoDesignOperationRequest(operation="results", task_id=run.task.id))
    assert [row["id"] for row in result["candidates"]] == ["parent"]
    other = design.operate(*run.args[:3], AutoDesignOperationRequest(operation="results", task_id=child.id))
    assert not other["candidates"] and not other["has_best_code"] and not other.get("best_id")
    assert not run.root.exists()


def test_json_log_only_exposes_the_actual_error_message(run):
    """Keep log line provenance without leaking structured prompts and stack traces."""
    log = {"level": "ERROR", "message": "invalid shape", "prompt": "private prompt", "traceback": "private trace"}
    path = f"{RUN}/logs/worker.jsonl"
    write_file(run.root, path, "{}\n" + json.dumps(log) + "\n")
    result = results.get_results(*run.args)
    assert result["failures"] == ["invalid shape"]
    assert "private" not in json.dumps(result)
    (source,) = result["logs"]
    assert source["path"] == path and source["start_line"] == source["end_line"] == 2
    assert results.verified_evidence(*run.args, source) == source
