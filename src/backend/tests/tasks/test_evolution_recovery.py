"""Exercise recovery when the task container outlives the worker."""

import json
import uuid
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.core.constants import TASK_CONTAINER_EXECUTION_LABEL
from app.models import Project, Task, TaskStatus
from app.services import evolution_recovery as recovery
from app.services.container_runtime import MANAGED_LABEL_KEY, MANAGED_LABEL_VALUE
from app.services.container_service import container_name


@pytest.fixture
def runtime(monkeypatch, tmp_path):
    """Provide a stopped container, its active database task, and its log directory."""
    now = datetime.now(UTC)
    task_id, user_id, project_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    task = SimpleNamespace(
        status=TaskStatus.RUNNING,
        celery_task_id=str(uuid.uuid4()),
        version_time=now - timedelta(minutes=3),
        project_id=project_id,
    )
    state = {
        "Status": "exited",
        "StartedAt": (now - timedelta(minutes=2)).isoformat(),
        "FinishedAt": (now - timedelta(minutes=1)).isoformat(),
        "ExitCode": 0,
    }
    container = SimpleNamespace(
        name=container_name(str(task_id)),
        labels={MANAGED_LABEL_KEY: MANAGED_LABEL_VALUE, "task_id": str(task_id)},
        attrs={"State": state},
        reload=Mock(),
        remove=Mock(),
    )
    db = SimpleNamespace(get=lambda model, key: {
        (Task, task_id): task,
        (Project, project_id): SimpleNamespace(user_id=user_id),
    }.get((model, key)))
    monkeypatch.setattr(recovery, "get_db_session", lambda: nullcontext(db))
    monkeypatch.setattr(recovery, "get_project_home", lambda *_: str(tmp_path))
    monkeypatch.setattr(recovery, "read_all_logs", lambda _: [])
    finalized = Mock(return_value=True)
    monkeypatch.setattr(recovery, "_finalize_task", finalized)
    directory = tmp_path / f"code_user-{user_id}" / str(task_id)
    directory.mkdir(parents=True)
    return SimpleNamespace(
        now=now, task=task, container=container, state=state, finalized=finalized, directory=directory,
    )


def test_recover_success_with_missing_log_tail(runtime, monkeypatch):
    """Keep one copy of each relayed event and restore the disk-only final state."""
    timestamp = runtime.state["StartedAt"]
    shared = {"type": "log", "message": "started", "timestamp": timestamp}
    worker_only = {"type": "print", "message": "stdout", "timestamp": timestamp}
    final = {"type": "final_state", "data": {"state": "completed"}}
    monkeypatch.setattr(recovery, "read_all_logs", lambda _: [shared, worker_only])
    events = runtime.directory / ".events.jsonl"
    events.write_text(f"{json.dumps(shared)}\n{json.dumps(final)}\n{{broken", encoding="utf-8")

    assert recovery._reconcile_container(runtime.container, runtime.now)
    runtime.finalized.assert_called_once_with(
        runtime.task.celery_task_id,
        TaskStatus.COMPLETED,
        recovered_logs=[shared, worker_only, {**final, "timestamp": runtime.state["FinishedAt"]}],
        finished_at=datetime.fromisoformat(runtime.state["FinishedAt"]),
    )
    runtime.container.remove.assert_called_once_with(v=True)


@pytest.mark.parametrize("exit_code, oom_killed", [(1, False), (137, True)])
def test_failed_container_recovers_as_failure(runtime, exit_code, oom_killed):
    """Turn a verified abnormal exit into a failed task with an actionable log."""
    runtime.state.update(ExitCode=exit_code, OOMKilled=oom_killed)
    assert recovery._reconcile_container(runtime.container, runtime.now)
    assert runtime.finalized.call_args.args[1] == TaskStatus.FAILED
    assert runtime.finalized.call_args.kwargs["recovered_logs"][0]["type"] == "error"


@pytest.mark.parametrize("status", ["running", "paused", "created", "restarting"])
def test_reconciliation_preserves_live_containers(runtime, status):
    """Recheck the Docker state after listing to avoid removing a live container."""
    runtime.state["Status"] = status
    assert not recovery._reconcile_container(runtime.container, runtime.now)
    runtime.finalized.assert_not_called()
    runtime.container.remove.assert_not_called()


def test_recovery_preserves_evidence_when_persistence_fails(runtime):
    """Keep the exited container available for the next pass if no commit was made."""
    runtime.finalized.return_value = False
    assert not recovery._reconcile_container(runtime.container, runtime.now)
    runtime.container.remove.assert_not_called()


def test_recovery_discards_already_finalized_container(runtime):
    """Clean up a terminal task without writing its status or logs again."""
    runtime.task.status = TaskStatus.COMPLETED
    assert not recovery._reconcile_container(runtime.container, runtime.now)
    runtime.finalized.assert_not_called()
    runtime.container.remove.assert_called_once_with(v=True)


def test_recovery_ignores_container_from_an_older_execution(runtime):
    """Leave the current run alone if the discovered container predates it."""
    runtime.task.version_time = runtime.now - timedelta(seconds=15)
    assert not recovery._reconcile_container(runtime.container, runtime.now)
    runtime.finalized.assert_not_called()
    runtime.container.remove.assert_not_called()


def test_recovery_checks_container_execution_label(runtime):
    """Use the execution identity for labeled containers."""
    runtime.container.labels[TASK_CONTAINER_EXECUTION_LABEL] = str(uuid.uuid4())
    assert not recovery._reconcile_container(runtime.container, runtime.now)
    runtime.finalized.assert_not_called()
    runtime.container.remove.assert_not_called()

    runtime.container.labels[TASK_CONTAINER_EXECUTION_LABEL] = runtime.task.celery_task_id
    assert recovery._reconcile_container(runtime.container, runtime.now)
