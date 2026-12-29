"""Cover the native analysis boundary from runtime authorization to artifact access."""

import json
import os
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from unittest.mock import Mock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import models
from app.api import deps
from app.api.llm4ad.autodesign import router
from app.core.config import settings
from app.schemas.autodesign import AutoDesignRuntimeRequest
from app.services import autodesign_service as design
from app.services.autodesign_analysis import executor, jobs, operations, project_scripts
from app.services.paper_workspace_runtime import paper_workspace_runtime_token
from app.services.task_service.workspace_download import download_task_workspace
from tests.services.test_autodesign_queries import _checkpoint
from tests.services.test_autodesign_results import RUN
from tests.services.test_autodesign_results import run as run
from tests.services.test_autodesign_service import config as config
from tests.services.test_autodesign_service import entries as entries
from tests.services.test_autodesign_service import environment as environment
from tests.services.test_autodesign_service import make_task as make_task
from tests.services.test_autodesign_service import write_file

CHECKPOINT = f"{RUN}/checkpoints/iga_checkpoint_gen_8_deadbeef.json"


def _request(run, operation, **args):
    return AutoDesignRuntimeRequest(workspace_id=run.args[2], task_id=run.task.id, operation=operation, arguments=args)


@pytest.fixture
def sandbox(monkeypatch):
    """Replace only Docker so the actual snapshot, authorization and persistence run."""

    def execute(snapshot, script, timeout_seconds, cancelled=None):
        assert script and timeout_seconds == 60 and (not cancelled or not cancelled.is_set())
        assert snapshot.name == "data" and (snapshot / "current/dataset.json").exists()
        for path in snapshot.rglob("*"):
            if path.is_file():
                assert b"sentinel_secret" not in path.read_bytes()
        return {
            "status": "completed",
            "exit_code": 0,
            "stdout": "good",
            "stderr": "",
            "files": {"result.csv": b"fitness\n42\n"},
        }

    mock = Mock(side_effect=execute)
    monkeypatch.setattr(executor, "execute", mock)
    monkeypatch.setattr(executor, "environment_id", lambda: "analysis-image-v1")
    return mock


def test_input_file_fetch_is_selective(run, environment, monkeypatch):
    """A file listing must not download objects and reads must fetch only the requested object."""
    storage = environment.storage
    download = Mock(wraps=storage.download)
    monkeypatch.setattr(storage, "download", download)
    listing = design.list_files(*run.args[:3], "input")
    assert listing.files and not download.called
    file = design.read_file(*run.args[:3], "input", "knapsack_evaluator.py")
    assert file.content and download.call_count == 1
    assert download.call_args.args[0].endswith("/knapsack_evaluator.py")


def test_analysis_script_reads_only_selected_sources_and_reuses_results(run, sandbox, monkeypatch):
    """Verify original evidence, redaction, cache invalidation and immutable output checks."""
    snapshot = _checkpoint(8)
    snapshot["metadata"]["state_tracker"]["config"] = {"api_key": "sentinel_secret"}
    checkpoint = write_file(run.root, CHECKPOINT, json.dumps(snapshot))
    log = write_file(
        run.root, "logs/public.txt", "password=sentinel_secret\nclient_secret: sentinel_secret\napi-key=sentinel_secret"
    )
    snapshot["metadata"]["state_tracker"]["config"]["accessToken"] = "sentinel_secret"
    checkpoint.write_text(json.dumps(snapshot), encoding="utf-8")
    write_file(run.root, "logs/private.txt", "sentinel_secret")
    script = jobs.ScriptRequest(
        script="print('hi')",
        files=[{"path": "logs/public.txt"}, {"area": "input", "path": "knapsack_evaluator.py"}],
    )
    saved = checkpoint.read_bytes()
    first = jobs.run(*run.args, script)
    assert first["status"] == "completed" and not first["cached"]
    assert first["sources"][0]["path"] == CHECKPOINT
    assert not sandbox.call_args.args[0].exists()
    assert checkpoint.read_bytes() == saved
    same = jobs.run(*run.args, jobs.ScriptRequest(script_id=first["id"]))
    assert same["id"] == first["id"] and same["cached"] and sandbox.call_count == 1
    log.write_text("new content", encoding="utf-8")
    updated = jobs.run(*run.args, script)
    assert not updated["cached"] and updated["snapshot_id"] != first["snapshot_id"]
    monkeypatch.setattr(executor, "environment_id", lambda: "analysis-image-v2")
    assert not jobs.run(*run.args, script)["cached"]
    assert len(jobs.history(*run.args)["items"]) == 3
    assert jobs.artifact(*run.args, first["id"], "result.csv") == b"fitness\n42\n"
    result = jobs.output(*run.args, jobs.OutputRequest(script_id=first["id"], name="result.csv", offset=8))
    assert result["content"] == "42\n"
    root = jobs.workspace_path(run.user.id, run.args[2]) / str(run.task.id)
    (root / first["id"] / "files" / "result.csv").write_bytes(b"tampered")
    with pytest.raises(HTTPException) as error:
        jobs.artifact(*run.args, first["id"], "result.csv")
    assert error.value.status_code == 409


def test_project_analysis_replays_without_private_inputs(run, sandbox, environment):
    """The run browser and workspace ZIP expose the script plus portable, measured data only."""
    source = """from llm4ad_analysis import Experiment
exp = Experiment.current()
assert exp.config() == {} and exp.metadata()["portable"]
assert exp.files() == [] and exp.logs() == []
print(len(exp.history()), len(exp.islands()), len(exp.candidates()))
"""
    saved = environment.storage.files.copy()
    write_file(run.root, CHECKPOINT, json.dumps(_checkpoint(8)))
    write_file(run.root, "notes.txt", "private-selected-file")
    request = jobs.ScriptRequest(script=source, label="../bad.py", files=[{"path": "notes.txt"}])
    row = jobs.run(*run.args, request)
    assert not row.get("script_save_failed")
    relative = row["script_path"]
    assert relative.startswith("script/analysis-") and relative.endswith("/analysis.py")
    assert jobs.detail(*run.args, row["id"])["script_path"] == relative
    assert jobs.history(*run.args)["items"][0]["script_path"] == relative
    assert relative in {item.path for item in design.list_files(*run.args[:3], "run").files}
    assert design.read_file(*run.args[:3], "run", relative).content == source
    assert jobs.run(*run.args, request)["script_path"] == relative
    assert sandbox.call_count == 1 and environment.storage.files == saved
    script = run.root / relative
    assert script.read_text() == source
    measurements = (script.parent / "measurements.json").read_text()
    assert "private-selected-file" not in measurements and str(run.task.id) not in measurements
    assert subprocess.check_output([sys.executable, "-B", "analysis.py"], cwd=script.parent).strip() == b"9 3 15"
    path, _ = download_task_workspace(run.db, run.task.id, run.user)
    try:
        with zipfile.ZipFile(path) as archive:
            assert archive.read(relative) == source.encode()
            assert archive.read(relative.replace("analysis.py", "measurements.json")) == measurements.encode()
    finally:
        path.unlink(missing_ok=True)


def test_script_project_conflict_keeps_user_edits_and_private_results(run, sandbox):
    """Neither edited code nor an unsafe destination should prevent access to private results."""
    request = jobs.ScriptRequest(script="print(42)")
    row = jobs.run(*run.args, request)
    script = run.root / row["script_path"]
    script.write_text("# owner edits")
    replay = jobs.run(*run.args, request)
    assert replay["cached"] and replay["script_save_failed"] and not replay.get("script_path")
    assert script.read_text() == "# owner edits" and sandbox.call_count == 1
    assert jobs.artifact(*run.args, row["id"], "result.csv")
    assert jobs.detail(*run.args, row["id"])["script"] == "print(42)"


def test_script_destination_refuses_redirect_and_recovers_on_replay(run, sandbox, tmp_path):
    """Replaying successfully can fill in a legacy record with a missing project copy."""
    other = tmp_path / "other-owner"
    other.mkdir()
    run.root.mkdir(parents=True, exist_ok=True)
    target = run.root / "script"
    target.symlink_to(other, target_is_directory=True)
    request = jobs.ScriptRequest(script="print(42)")
    row = jobs.run(*run.args, request)
    assert row["script_save_failed"] and not row.get("script_path")
    assert not list(other.iterdir())
    target.unlink()
    record = jobs.workspace_path(run.user.id, run.args[2]) / str(run.task.id) / row["id"] / "record.json"
    legacy = json.loads(record.read_bytes())
    legacy.pop("script_save_failed")
    record.write_text(json.dumps(legacy))
    assert jobs.history(*run.args)["items"][0]["id"] == row["id"]
    replay = jobs.run(*run.args, request)
    assert replay["cached"] and sandbox.call_count == 1
    assert (run.root / replay["script_path"]).is_file()
    assert jobs.detail(*run.args, row["id"])["script_path"] == replay["script_path"]


def test_failed_script_is_history_only(run, sandbox):
    """Keep diagnostics in the conversation without exporting broken intermediates."""
    sandbox.side_effect = None
    sandbox.return_value = {"files": {}, "status": "failed", "exit_code": 1, "stdout": "", "stderr": "failed"}
    row = jobs.run(*run.args, jobs.ScriptRequest(script="raise ValueError()"))
    assert not row.get("script_path") and not (run.root / "script").exists()
    assert jobs.detail(*run.args, row["id"])["stderr"] == "failed"


def test_project_scripts_survive_execution_without_entering_evaluator(run, sandbox, monkeypatch):
    """Exercise real workspace cleanup and recovery after a failed execution."""
    from app.tasks import evolution

    request = jobs.ScriptRequest(script="print(42)")
    script = run.root / jobs.run(*run.args, request)["script_path"]
    assert sandbox.call_count == 1
    monkeypatch.setattr(evolution, "push_log_entry", lambda *args: None)
    data = {
        "task_id": str(run.task.id),
        "user_id": str(run.user.id),
        "run_dir": str(run.root),
        "input_data_path": run.task.input_data_path,
    }
    with pytest.raises(RuntimeError, match="simulated"), project_scripts.preserve_for_execution(data):
        evolution._prepare_run_environment(data)
        assert not (run.root / "script").exists()
        assert (run.root / "knapsack_evaluator.py").exists()
        raise RuntimeError("simulated evaluation failure")
    assert script.read_text() == request.script


@pytest.mark.parametrize("damage", ["deleted", "changed", "broken_record"])
def test_cache_ignores_incomplete_runs(run, sandbox, damage):
    """Do not return a stale script ID when a prior output has disappeared or changed."""
    request = jobs.ScriptRequest(script="print(42)")
    first = jobs.run(*run.args, request)
    root = jobs.workspace_path(run.user.id, run.args[2]) / str(run.task.id) / first["id"]
    artifact = root / "files" / "result.csv"
    if damage == "deleted":
        artifact.unlink()
    elif damage == "changed":
        artifact.write_bytes(b"updated")
    else:
        (root / "record.json").write_bytes(b"{")
    retry = jobs.run(*run.args, request)
    assert not retry["cached"] and retry["id"] != first["id"] and sandbox.call_count == 2


@pytest.mark.parametrize("path", ["../secret", "/outside", ".env", "input/.ssh/key", "linked", "binary.txt"])
def test_script_rejects_untrusted_paths_and_binary_data(run, sandbox, path):
    """Reject path traversal, hidden credentials, links and invalid file types before execution."""
    target = write_file(run.root, "binary.txt", "\x00")
    if path == "linked":
        (run.root / "linked").symlink_to(target)
    with pytest.raises(HTTPException):
        jobs.run(*run.args, jobs.ScriptRequest(script="pass", files=[{"path": path}]))
    sandbox.assert_not_called()


def test_capacity_and_retention_are_workspace_scoped(run, sandbox, monkeypatch):
    """Enforce the shared worker limit and prune only the oldest record of this task."""
    root = jobs.workspace_path(run.user.id, run.args[2]) / str(run.task.id)
    root.mkdir(parents=True)
    request = jobs.ScriptRequest(script="pass", refresh=True)
    with jobs._slot(root), jobs._slot(root):
        with pytest.raises(HTTPException) as error:
            jobs.run(*run.args, request)
        assert error.value.status_code == 429
        sandbox.assert_not_called()
    monkeypatch.setattr(jobs, "_RETAIN", 2)
    ids = [jobs.run(*run.args, request)["id"] for _ in range(3)]
    assert [job["id"] for job in jobs.history(*run.args)["items"]] == ids[:0:-1]
    with pytest.raises(HTTPException) as error:
        jobs.artifact(*run.args, ids[0], "result.csv")
    assert error.value.status_code == 404


def test_job_scope_and_lock(run, sandbox, make_task, environment):
    """Compare only family members and enforce the existing task editing lock."""
    db = run.db
    sibling = make_task(project=db.get(models.Project, run.task.project_id), parent=run.task)
    unrelated = make_task()
    for tool in ("compare_experiments", "run_analysis_script"):
        args = {"script": "pass"} if tool == "run_analysis_script" else {}
        with pytest.raises(HTTPException):
            operations.operate(db, run.user, _request(run, tool, comparison_task_id=str(unrelated.id), **args))
    sandbox.assert_not_called()
    request = jobs.ScriptRequest(script="pass", comparison_task_id=sibling.id)
    result = jobs.run(*run.args, request)
    assert result["comparison_task_id"] == str(sibling.id)
    with pytest.raises(HTTPException):
        jobs.detail(db, environment.other, run.args[2], run.task.id, result["id"])
    with pytest.raises(HTTPException):
        jobs.detail(db, run.user, run.args[2], sibling.id, result["id"])
    sibling.status = models.TaskStatus.RUNNING
    db.add(sibling)
    db.commit()
    with pytest.raises(HTTPException) as locked:
        jobs.run(*run.args, request)
    assert locked.value.status_code == 409 and sandbox.call_count == 1


def test_runtime_tools_and_download_routes(run, sandbox):
    """Exercise the public read boundary and the private runtime operation token."""
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[deps.get_db] = lambda: run.db
    app.dependency_overrides[deps.get_current_user] = lambda: run.user
    client = TestClient(app)
    payload = _request(run, "run_analysis_script", script="print(42)").model_dump(mode="json")
    endpoint = "/autodesign/runtime/operations"
    assert client.post(endpoint, json=payload).status_code == 401
    token = paper_workspace_runtime_token(run.args[2])
    headers = {"x-llm4ad-runtime-token": token}
    response = client.post(endpoint, headers=headers, json=payload)
    assert response.status_code == 200, response.text
    row = response.json()
    sandbox.assert_called_once()
    for name, args in (
        ("get_experiment_summary", {}),
        ("query_experiment", {"section": "candidates"}),
        ("get_analysis_output", {"script_id": row["id"]}),
    ):
        response = client.post(endpoint, headers=headers, json={**payload, "operation": name, "arguments": args})
        assert response.status_code == 200, response.text
    base = f"/autodesign/sessions/{run.args[2]}/analysis"
    params = {"task_id": str(run.task.id)}
    assert client.get(base, params=params).json()["items"][0]["id"] == row["id"]
    assert client.get(f"{base}/{row['id']}", params=params).json()["script"] == "print(42)"
    output = client.get(f"{base}/{row['id']}/files/result.csv", params=params)
    assert output.status_code == 200 and output.headers["X-Content-Type-Options"] == "nosniff"
    assert "attachment" in output.headers["Content-Disposition"] and b"42" in output.content
    assert client.get(f"{base}/{row['id']}/files/notfound.csv", params=params).status_code == 404


@pytest.mark.skipif(not os.getenv("AUTODESIGN_ANALYSIS_TEST_ROOT"), reason="Requires the offline runner")
def test_real_script_and_chart_from_project(run, monkeypatch):
    """Process a checkpoint in an actual sandbox and verify the resulting chart and cached replay."""
    with tempfile.TemporaryDirectory(dir=os.environ["AUTODESIGN_ANALYSIS_TEST_ROOT"]) as home:
        monkeypatch.setattr(settings, "DOCKER_PROJECT_HOME", home)
        original = Path(os.environ["HOST_PROJECT_HOME"]) / Path(home).name
        monkeypatch.setattr(settings, "HOST_PROJECT_HOME", str(original))
        project = Path(home) / f"code_user-{run.user.id}" / str(run.task.id)
        write_file(project, CHECKPOINT, json.dumps(_checkpoint(8)))
        script = """
from llm4ad_analysis import Experiment
import matplotlib.pyplot as plt
exp = Experiment.current()
rows = exp.history(as_frame=True)
assert len(exp.islands()) == 3 and len(exp.candidates()) == 15
assert exp.latest_checkpoint()['generation'] == 8
print(len(rows))
rows.to_csv("series.csv", index=False)
plt.plot(rows.generation, rows.best_score)
plt.savefig("curve.png")
"""
        result = jobs.run(*run.args, jobs.ScriptRequest(script=script))
        assert result["status"] == "completed", result
        assert result["stdout"].strip() == "9"
        assert jobs.artifact(*run.args, result["id"], "curve.png").startswith(b"\x89PNG")
        assert b"generation" in jobs.artifact(*run.args, result["id"], "series.csv")
        repeat = jobs.run(*run.args, jobs.ScriptRequest(script_id=result["id"]))
        assert repeat["cached"] and repeat["id"] == result["id"]
