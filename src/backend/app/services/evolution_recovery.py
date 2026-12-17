"""Recover evolution results left behind when a worker loses its container."""

import asyncio
import json
import uuid
from collections import Counter
from datetime import UTC, datetime, timedelta
from pathlib import Path

from docker.errors import NotFound
from docker.models.containers import Container
from loguru import logger

from app.core.config import settings
from app.core.constants import EVENTS_FILENAME, TASK_CONTAINER_EXECUTION_LABEL
from app.core.db import get_db_session
from app.core.docker import get_docker_client
from app.core.env_detect import get_project_home
from app.core.redis import read_all_logs
from app.models import Project, Task, TaskStatus
from app.services.container_runtime import MANAGED_LABEL_KEY, MANAGED_LABEL_VALUE
from app.services.container_service import container_name
from app.tasks.evolution import _finalize_task
from app.utils.log_persist import _parse_timestamp, sanitize_for_json

_RECONCILE_INTERVAL_SECONDS = 60
_FINALIZATION_GRACE = timedelta(seconds=30)


def _event_key(event: dict) -> str:
    """Match the original container event to the copy relayed through Redis."""
    return json.dumps(sanitize_for_json(event), sort_keys=True)


def _recover_logs(task_id: uuid.UUID, user_id: uuid.UUID, finished_at: datetime) -> list[dict]:
    """Merge durable container events with the logs the worker already relayed."""
    try:
        logs = read_all_logs(task_id)
    except Exception:
        logger.exception("Could not load relayed logs for evolution task {}", task_id)
        logs = []

    home = Path(get_project_home(settings.HOST_PROJECT_HOME, settings.DOCKER_PROJECT_HOME)).resolve()
    events_path = home / f"code_user-{user_id}" / str(task_id) / EVENTS_FILENAME
    relayed = Counter(_event_key(event) for event in logs)
    try:
        if events_path.resolve() == events_path and events_path.is_file():
            with events_path.open(encoding="utf-8", errors="replace") as events:
                for line in events:
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(event, dict) or not isinstance(event.get("type"), str):
                        continue
                    key = _event_key(event)
                    if relayed[key] > 0:
                        relayed[key] -= 1
                    else:
                        logs.append(event)
    except (OSError, RuntimeError):
        logger.exception("Could not load durable events for evolution task {}", task_id)

    for event in logs:
        if _parse_timestamp(event.get("timestamp")) is None:
            event["timestamp"] = finished_at.isoformat()
    return logs


def _reconcile_container(container: Container, now: datetime) -> bool:
    """Finalize one exited task and discard its container after the DB commit."""
    container.reload()
    labels = container.labels
    try:
        task_id = uuid.UUID(labels.get("task_id", ""))
    except ValueError:
        return False
    if labels.get(MANAGED_LABEL_KEY) != MANAGED_LABEL_VALUE or container.name != container_name(str(task_id)):
        return False

    state = container.attrs["State"]
    if state["Status"] not in ("exited", "dead") or state.get("Running"):
        return False
    started_at = _parse_timestamp(state.get("StartedAt"))
    finished_at = _parse_timestamp(state.get("FinishedAt"))
    if not started_at or not finished_at or not started_at <= finished_at <= now - _FINALIZATION_GRACE:
        return False

    with get_db_session() as db:
        task = db.get(Task, task_id)
        if task is None or task.status in (TaskStatus.COMPLETED, TaskStatus.FAILED):
            container.remove(v=True)
            return False
        if task.status != TaskStatus.RUNNING or not task.celery_task_id:
            return False
        celery_task_id = task.celery_task_id
        execution_id = labels.get(TASK_CONTAINER_EXECUTION_LABEL)
        if execution_id:
            if execution_id != celery_task_id:
                return False
        elif started_at < task.version_time.replace(tzinfo=UTC):
            # Older images lacked an execution label. The version time predates its one permitted run.
            return False
        user_id = db.get(Project, task.project_id).user_id

    logs = _recover_logs(task_id, user_id, finished_at)
    succeeded = state["Status"] == "exited" and state.get("ExitCode") == 0 and not state.get("OOMKilled")
    status = TaskStatus.COMPLETED if succeeded else TaskStatus.FAILED
    if not succeeded:
        logs.append({
            "type": "error",
            "timestamp": finished_at.isoformat(),
            "error_type": "EvolutionContainerExit",
            "error_message": "Evolution container ran out of memory" if state.get("OOMKilled")
            else f"Evolution container exited with code {state.get('ExitCode', 'unknown')}",
        })
    if not _finalize_task(celery_task_id, status, recovered_logs=logs, finished_at=finished_at):
        return False
    container.remove(v=True)
    return True


def reconcile_finished_evolutions(task_id: uuid.UUID | None = None) -> int:
    """Recover exited evolution jobs while leaving live and unowned containers alone.

    Args:
        task_id: Optional task ID for a targeted recovery.

    Returns:
        Number of tasks finalized by this pass.
    """
    labels = [f"{MANAGED_LABEL_KEY}={MANAGED_LABEL_VALUE}", f"task_id={task_id}" if task_id else "task_id"]
    containers = get_docker_client().containers.list(
        all=True, filters={"label": labels, "status": ["exited", "dead"]}, sparse=True,
    )
    now = datetime.now(UTC)
    recovered = 0
    for container in containers:
        try:
            recovered += _reconcile_container(container, now)
        except NotFound:
            # The task worker or another application process already cleaned it up.
            continue
        except Exception:
            logger.exception("Unable to reconcile evolution container {}", container.short_id)
    return recovered


async def run_evolution_recovery_loop() -> None:
    """Periodically finish orphaned jobs independently of the Celery worker."""
    while True:
        try:
            await asyncio.to_thread(reconcile_finished_evolutions)
        except Exception:
            logger.exception("Evolution recovery pass failed")
        await asyncio.sleep(_RECONCILE_INTERVAL_SECONDS)
