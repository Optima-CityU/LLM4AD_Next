"""任务日志读取。

提供游标分页的任务日志查询，优先读取数据库中已持久化的日志，运行中任务
回退到 Redis，并支持按类型/级别/消息全文过滤。
"""

import uuid
from datetime import UTC, datetime

from sqlmodel import Session, select

from app import models
from app.schemas import task as schemas

from .auth import get_task_with_auth


def has_persisted_logs(db: Session, task_id: uuid.UUID) -> bool:
    """检查任务在 task_log 表中是否存在已持久化的日志条目。"""
    return db.exec(select(models.TaskLog.id).where(models.TaskLog.task_id == task_id).limit(1)).first() is not None


def get_task_logs(
    db: Session,
    task_id: uuid.UUID,
    current_user: models.User,
    cursor: str | None = None,
    limit: int = 100,
    log_type: list[str] | None = None,
    level: list[str] | None = None,
    message_query: str | None = None,
) -> schemas.TaskLogsResponse:
    """读取任务日志：游标分页，倒序查询。

    游标编码为 base64(timestamp_iso|uuid)，标识上一页最早的一条记录。
    首次请求不传 cursor，返回最新的 limit 条；后续传入 next_cursor 向前翻页。
    返回的 entries 按时间正序排列，方便前端直接渲染。

    Args:
        db: 数据库会话。
        task_id: 任务 ID。
        current_user: 当前认证用户。
        cursor: 分页游标（base64 编码）。
        limit: 每页条数。
        log_type: 按日志类型过滤，支持多选。
        level: 按日志级别过滤，支持多选。
        message_query: 在消息字段中进行全文检索。

    Returns:
        任务日志游标分页响应。
    """
    task = get_task_with_auth(db, task_id, current_user)
    if task.uses_archive_logs_only or has_persisted_logs(db, task.id):
        return _get_task_logs_from_db(db, task, cursor, limit, log_type, level, message_query)
    return _get_task_logs_from_redis(task, cursor, limit, log_type, level, message_query)


def _decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    """Decode a cursor string into (timestamp, id)."""
    import base64

    raw = base64.urlsafe_b64decode(cursor).decode()
    ts_str, id_str = raw.rsplit("|", 1)
    ts = datetime.fromisoformat(ts_str)
    return ts, uuid.UUID(id_str)


def _encode_cursor(timestamp: datetime, log_id: uuid.UUID) -> str:
    """Encode (timestamp, id) into an opaque cursor string."""
    import base64

    raw = f"{timestamp.isoformat()}|{log_id}"
    return base64.urlsafe_b64encode(raw.encode()).decode()


def _with_archive_nodes(
    db: Session,
    task: models.Task,
    rows: list[models.TaskLog],
    log_type: list[str] | None,
    level: list[str] | None,
    message_query: str | None,
    before: tuple[datetime, uuid.UUID] | None = None,
) -> list[models.TaskLog]:
    """Merge legacy archive nodes using the same timestamp and ID order as SQL."""
    if (
        not task.uses_archive_logs_only
        or (task.archive_origin or {}).get("graph_indexed")
        or (log_type and "generated" not in log_type)
    ):
        return rows
    from app.services.evolution_archive_history import legacy_graph_row, legacy_graph_rows

    rows = [legacy_graph_row(row) for row in rows]
    if level or message_query:
        return rows
    recovered = legacy_graph_rows(db, task, rows)
    if not recovered:
        return rows

    def key(row: models.TaskLog) -> tuple[datetime, uuid.UUID]:
        stamp = row.timestamp or row.created_time
        return (stamp if stamp.tzinfo else stamp.replace(tzinfo=UTC), row.id)

    if before:
        stamp, identifier = before
        boundary = (stamp if stamp.tzinfo else stamp.replace(tzinfo=UTC), identifier)
        recovered = [row for row in recovered if key(row) < boundary]
    return sorted([*rows, *recovered], key=key)


def persisted_log_rows(
    db: Session,
    task: models.Task,
    *,
    log_type: list[str] | None = None,
    level: list[str] | None = None,
    message_query: str | None = None,
    before: tuple[datetime, uuid.UUID] | None = None,
    limit: int = 0,
) -> list[models.TaskLog]:
    """Read persisted logs in chronological order for an already authorized task.

    The graph, reports and cursor pages must agree on the ordering of older
    workers' records, which sometimes have no event timestamp.
    """
    from sqlalchemy import func, tuple_

    from app.models import TaskLog

    stamp = func.coalesce(TaskLog.timestamp, TaskLog.created_time)
    query = select(TaskLog).where(TaskLog.task_id == task.id)
    if log_type:
        query = query.where(TaskLog.type.in_(log_type))
    if level:
        query = query.where(TaskLog.level.in_(level))
    if message_query:
        query = query.where(TaskLog.message.contains(message_query))
    if before:
        query = query.where(tuple_(stamp, TaskLog.id) < tuple_(*before))
    if limit:
        query = query.order_by(stamp.desc(), TaskLog.id.desc()).limit(limit)
    else:
        query = query.order_by(stamp, TaskLog.id)
    rows = list(db.exec(query).all())
    if limit:
        rows.reverse()
    rows = _with_archive_nodes(db, task, rows, log_type, level, message_query, before)
    return rows[-limit:] if limit else rows


def _filter_redis_entries(
    entries: list[dict],
    log_type: list[str] | None,
    level: list[str] | None,
    message_query: str | None,
) -> list[dict]:
    """对 Redis 中的日志条目按 type/level/message 做内存过滤。"""
    if not entries:
        return entries
    if not log_type and not level and not message_query:
        return entries

    type_set = set(log_type) if log_type else None
    level_set = set(level) if level else None
    result = []
    for entry in entries:
        if type_set is not None and entry.get("type") not in type_set:
            continue
        if level_set is not None and entry.get("level") not in level_set:
            continue
        if message_query:
            msg = entry.get("message")
            if not msg or message_query not in msg:
                continue
        result.append(entry)
    return result


def _get_task_logs_from_db(
    db: Session,
    task: models.Task,
    cursor: str | None,
    limit: int,
    log_type: list[str] | None,
    level: list[str] | None,
    message_query: str | None,
) -> schemas.TaskLogsResponse:
    """Return the full graph or a page with one lookahead row for the cursor."""
    from app.utils.log_persist import strip_generated_fields_for_list, task_log_to_dict

    rows = persisted_log_rows(
        db,
        task,
        log_type=log_type,
        level=level,
        message_query=message_query,
        before=_decode_cursor(cursor) if cursor and limit else None,
        limit=limit + 1 if limit else 0,
    )
    has_more = limit > 0 and len(rows) > limit
    next_cursor = None
    if has_more:
        rows = rows[-limit:]
        oldest = rows[0]
        next_cursor = _encode_cursor(oldest.timestamp or oldest.created_time, oldest.id)

    entries = [task_log_to_dict(row) for row in rows]
    for entry in entries:
        strip_generated_fields_for_list(entry)

    return schemas.TaskLogsResponse(
        task_id=task.id,
        source="db",
        entries=entries,
        next_cursor=next_cursor,
        has_more=has_more,
    )


def _get_task_logs_from_redis(
    task: models.Task,
    cursor: str | None,
    limit: int,
    log_type: list[str] | None = None,
    level: list[str] | None = None,
    message_query: str | None = None,
) -> schemas.TaskLogsResponse:
    """Cursor-paginated log retrieval from Redis, reverse chronological."""
    import base64

    from app.core.redis import read_all_logs
    from app.utils.log_persist import strip_generated_fields_for_list

    all_entries = read_all_logs(task.id)
    all_entries = _filter_redis_entries(all_entries or [], log_type, level, message_query)

    if not all_entries:
        return schemas.TaskLogsResponse(
            task_id=task.id,
            source="redis",
            entries=[],
            next_cursor=None,
            has_more=False,
        )

    if cursor and limit:
        cursor_idx = int(base64.urlsafe_b64decode(cursor).decode())
    else:
        cursor_idx = len(all_entries)

    start = max(cursor_idx - limit, 0) if limit else 0
    end = cursor_idx
    page = all_entries[start:end]

    for entry in page:
        strip_generated_fields_for_list(entry)

    has_more = start > 0
    next_cursor = None
    if has_more:
        next_cursor = base64.urlsafe_b64encode(str(start).encode()).decode()

    return schemas.TaskLogsResponse(
        task_id=task.id,
        source="redis",
        entries=page,
        next_cursor=next_cursor,
        has_more=has_more,
    )
