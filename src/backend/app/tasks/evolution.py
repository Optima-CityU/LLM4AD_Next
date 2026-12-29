"""演化算法任务模块。

定义 LLM4AD 演化算法的 Celery 异步任务。任务在隔离容器中执行
（见 :mod:`app.services.evolution_runner`）；日志与指标经 Redis 实时推送，
任务结束后持久化到数据库。
"""

import os
import threading
import traceback
import uuid
from datetime import UTC, datetime

import celery.contrib.abortable
from loguru import logger
from sqlalchemy import update
from sqlmodel import select

from app.core.celery import celery_app
from app.core.config import settings
from app.core.db import get_db_session
from app.core.redis import (
    acquire_task_execution_lock,
    push_log_entry,
    read_all_logs,
    release_task_execution_lock,
    renew_task_execution_lock,
)
from app.models import Task, TaskStatus
from app.services.autodesign_analysis.project_scripts import preserve_for_execution

# ---- 任务状态与终态收尾 ----


def _update_task_status(celery_task_id: str, status: TaskStatus) -> str | None:
    """根据 Celery 任务 ID 更新数据库中对应 Task 的状态，并推送状态事件到 Redis 队列。

    Returns:
        业务 task_id（字符串），未找到时返回 None。
    """
    try:
        with get_db_session() as session:
            query = select(Task).where(Task.celery_task_id == celery_task_id)
            task = session.exec(query).first()
            if task:
                if status == TaskStatus.RUNNING and task.status in (
                    TaskStatus.COMPLETED,
                    TaskStatus.FAILED,
                ):
                    logger.warning(
                        f"任务 {task.id} 已是终态 {task.status}，跳过延迟消息的状态更新"
                    )
                    return None
                task.status = status
                task.updated_time = datetime.now(UTC)
                session.add(task)
                session.commit()
                push_log_entry(
                    task.id,
                    {
                        "type": "status",
                        "status": status.value,
                        "timestamp": datetime.now(UTC).isoformat(),
                    },
                )
                logger.info(f"任务 {task.id} 状态已更新为 {status}")
                return str(task.id)
    except Exception as e:
        logger.error(f"更新任务状态失败，celery_task_id={celery_task_id}: {e}")
    return None


def _finalize_task(
    celery_task_id: str,
    status: TaskStatus,
    *,
    recovered_logs: list[dict] | None = None,
    finished_at: datetime | None = None,
) -> bool:
    """Persist a task's terminal status and logs in the same transaction.

    The conditional update gives one caller ownership of finalization even
    when a worker, an API stop request and recovery race.

    Args:
        celery_task_id: Celery execution ID associated with the task.
        status: Terminal status to persist.
        recovered_logs: Logs rebuilt from the exited container, if available.
        finished_at: Actual completion time when reconciling an exited container.

    Returns:
        Whether this caller committed the terminal state.
    """
    now = finished_at or datetime.now(UTC)
    try:
        with get_db_session() as session:
            stmt = (
                update(Task)
                .where(Task.celery_task_id == celery_task_id)
                .where(Task.status.not_in([TaskStatus.COMPLETED, TaskStatus.FAILED]))
                .values(status=status, updated_time=now)
            )
            result = session.execute(stmt)
            if result.rowcount == 0:
                return False

            task = session.exec(select(Task).where(Task.celery_task_id == celery_task_id)).one()
            task_id = task.id
            remote = (task.input_args or {}).get("evaluator", {}).get("type") == "remote"
            logs = recovered_logs
            if logs is None:
                try:
                    logs = read_all_logs(task_id)
                except Exception:
                    logger.exception("Could not read logs for evolution task {}", task_id)
                    logs = []

            if logs:
                from app.utils.log_persist import bulk_insert_task_logs, sanitize_for_json

                bulk_insert_task_logs(session, task_id, sanitize_for_json(logs))
            session.commit()
    except Exception:
        logger.exception("Could not finalize evolution execution {}", celery_task_id)
        return False

    if remote:
        try:
            from app.services.remote_evaluation import cancel_task_jobs

            with get_db_session() as session:
                cancel_task_jobs(session, task_id)
        except Exception:
            logger.exception("Could not cancel remaining remote evaluations for task {}", task_id)

    try:
        from app.tasks.evaluation_data import recover_uploads

        recover_uploads.delay()
    except Exception:
        logger.warning("Evaluation recovery could not be queued after task finalization; durable records remain")

    push_log_entry(task_id, {"type": "status", "status": status.value, "timestamp": now.isoformat()})
    push_log_entry(task_id, {"type": "end", "timestamp": now.isoformat()})
    logger.info("Finalized evolution task {} as {} with {} logs", task_id, status.value, len(logs))

    try:
        from app.services.credential_broker import revoke_task_tokens

        revoke_task_tokens(task_id)
    except Exception:
        logger.exception("Could not revoke credentials for evolution task {}", task_id)
    return True


# ---- 运行环境准备与任务入口 ----


def _prepare_run_environment(data: dict) -> None:
    """清理上次运行产物并准备输入数据，保证幂等执行。

    Redis 日志和数据库日志已在提交 Celery 任务前由 run_task() 清除。
    本函数负责：
    1. 删除整个运行目录，确保干净环境。
    2. 从 S3 重新下载输入数据到运行目录。

    Args:
        data: 任务数据字典，包含 task_id、run_dir 和 input_data_path。
    """
    import shutil

    from app.core.storage import storage

    task_id = str(data["task_id"])
    run_dir = data["run_dir"]

    # 1. 删除整个运行目录
    push_log_entry(
        task_id, {"type": "system", "message": "正在初始化运行目录...", "timestamp": datetime.now(UTC).isoformat()}
    )
    if os.path.isdir(run_dir):
        try:
            shutil.rmtree(run_dir)
            logger.info(f"已清理上次运行目录: {run_dir}")
        except Exception as e:
            logger.warning(f"清理运行目录失败 {run_dir}: {e}")

    # 2. 从 S3 重新下载输入数据
    push_log_entry(
        task_id, {"type": "system", "message": "正在初始化输入数据...", "timestamp": datetime.now(UTC).isoformat()}
    )
    input_data_path = data.get("input_data_path")
    if input_data_path:
        if not storage.download_files_local(input_data_path, local_path=run_dir, strip_first_level=True):
            raise RuntimeError(f"从 {input_data_path} 下载输入数据失败")

    # 3. 写入说明文件，提示本地编辑不会同步回任务参数
    push_log_entry(
        task_id, {"type": "system", "message": "正在初始化运行环境...", "timestamp": datetime.now(UTC).isoformat()}
    )
    os.makedirs(run_dir, exist_ok=True)
    notice_path = os.path.join(run_dir, "README.txt")
    try:
        with open(notice_path, "w", encoding="utf-8") as f:
            f.write(
                "注意事项\n"
                "========\n"
                "本目录中的文件在任务启动时从存储复制而来，"
                "每次重新运行都会被覆盖。\n\n"
                "在此处编辑文件不会更新任务参数。\n"
                "如需修改参数并重新运行，请使用任务面板中的"
                "参数调整功能。\n"
            )
    except Exception as e:
        logger.warning(f"写入说明文件失败 {run_dir}: {e}")
    push_log_entry(
        task_id, {"type": "system", "message": "任务运行环境准备完成...", "timestamp": datetime.now(UTC).isoformat()}
    )


@celery_app.task(bind=True, base=celery.contrib.abortable.AbortableTask)
def run_evolution(self, data: dict):
    """执行 LLM4AD 演化算法的 Celery 任务（容器隔离运行）。

    每次调用都是幂等的：执行前会清理上次运行的产物并重新下载输入数据。
    任务的终态写入与日志持久化集中在本函数的 try/except/finally 中，由
    :func:`_finalize_task` 唯一负责，避免与 API 端的停止逻辑产生并发写入。

    Args:
        data: 包含 run_args、run_dir、input_data_path 等的任务参数字典。
    """
    task_id = str(data["task_id"])
    final_status = TaskStatus.FAILED
    lock_owner_token = str(uuid.uuid4())
    lock_ttl_seconds = settings.TASK_TIME_LIMIT + 3600

    if not acquire_task_execution_lock(task_id, lock_owner_token, lock_ttl_seconds):
        logger.warning(f"任务 {task_id} 收到重复投递，已跳过执行")
        push_log_entry(
            task_id,
            {
                "type": "system",
                "message": "检测到重复任务投递，已跳过重复执行。",
                "timestamp": datetime.now(UTC).isoformat(),
            },
        )
        return

    stop_renewal = threading.Event()
    renewal = None
    if data.get("run_args", {}).get("evaluator", {}).get("type") == "remote":
        def renew():
            """Keep the running task lease and its proxy credentials alive."""
            from app.services.credential_broker import extend_task_tokens

            while not stop_renewal.wait(60):
                try:
                    renew_task_execution_lock(task_id, lock_owner_token, lock_ttl_seconds)
                    extend_task_tokens(task_id, lock_ttl_seconds, user_id=data.get("user_id"))
                except Exception:
                    logger.exception("Could not renew remote evolution execution lease")

        renewal = threading.Thread(target=renew, daemon=True)
        renewal.start()
    execution_claimed = False
    try:
        # 状态变更必须发生在取得执行锁后，避免延迟的重复消息重置已结束任务。
        if _update_task_status(self.request.id, TaskStatus.RUNNING) is None:
            logger.warning(f"任务 {task_id} 已结束或不存在，跳过延迟消息的执行")
            return
        execution_claimed = True
        try:
            with preserve_for_execution(data):
                _prepare_run_environment(data)

                from app.services.evolution_runner import run_evolution_container

                run_evolution_container(data, check_cancelled=self.is_aborted)
        except BaseException as exc:
            tb_str = traceback.format_exc()
            push_log_entry(
                task_id,
                {
                    "type": "error",
                    "timestamp": datetime.now(UTC).isoformat(),
                    "error_type": type(exc).__name__,
                    "error_message": str(exc),
                    "traceback": tb_str,
                },
            )
            raise
        else:
            final_status = TaskStatus.COMPLETED
    finally:
        try:
            if execution_claimed:
                _finalize_task(self.request.id, final_status)
        finally:
            stop_renewal.set()
            if renewal is not None:
                renewal.join(timeout=2)
            release_task_execution_lock(task_id, lock_owner_token)


@celery_app.task(bind=True, base=celery.contrib.abortable.AbortableTask, time_limit=0, soft_time_limit=0)
def run_remote_evolution(self, data: dict):
    """Run remote evaluations without timing out their offline waiting period."""
    run_evolution.push_request(id=self.request.id)
    try:
        return run_evolution.run(data)
    finally:
        run_evolution.pop_request()
