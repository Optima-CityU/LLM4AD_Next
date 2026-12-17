"""
FastAPI 应用入口。

初始化 FastAPI 应用实例，配置 CORS 中间件、Sentry 监控，
并注册 API 路由。
"""

import asyncio
import contextlib
from contextlib import asynccontextmanager

import sentry_sdk
from fastapi import FastAPI
from fastapi.routing import APIRoute
from loguru import logger

from app.api.main import api_router
from app.core.config import settings
from app.services.code_server_service import run_idle_cleanup_loop
from app.services.news_service import run_news_refresh_loop


def custom_generate_unique_id(route: APIRoute) -> str:
    """为 OpenAPI 生成唯一的操作 ID，格式为 {tag}-{route_name}。"""
    return f"{route.tags[0]}-{route.name}"


# 初始化 Sentry（非本地环境且配置了 DSN 时生效）
if settings.SENTRY_DSN and settings.ENVIRONMENT != "local":
    sentry_sdk.init(dsn=str(settings.SENTRY_DSN), enable_tracing=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """应用生命周期：启动 / 关闭后台任务。

    启动时拉起 code-server 空闲容器清理循环，并兜底处理上一次进程
    遗留的"幽灵 generating"调参轮次；关闭时取消清理循环。
    多 worker 部署时各进程都会运行清理，``docker stop`` 幂等无副作用。
    """
    from app.services.chat_tune_service import reset_orphan_turns

    try:
        reset_orphan_turns()
    except Exception:
        logger.exception("启动时重置 chat tune 幽灵轮次失败")

    try:
        from app.services.container_service import (
            cleanup_orphaned_chat_tune_containers,
        )

        cleanup_orphaned_chat_tune_containers()
    except Exception:
        logger.exception("启动时清理孤儿调参容器失败")

    try:
        # Recreate stale workspace containers after an image update so they do
        # not keep serving Agent Bridge code from an older task-runner image.
        from app.services.paper_workspace_runtime import (
            reconcile_paper_workspace_containers,
        )

        reconcile_paper_workspace_containers()
    except Exception:
        logger.exception("启动时对账科研工作区容器失败")

    try:
        # ARL 会话的容器由 session_id 确定性命名，会话删除后若清理失败就成了
        # 孤儿（每个会话两个容器、各 4g 内存上限）。启动期对账一次，同时为
        # 仍在运行的容器补活跃时间戳，否则空闲回收永远看不到它们。
        from app.services.arl.runtime import reconcile_arl_containers

        reconcile_arl_containers()
    except Exception:
        logger.exception("启动时对账 ARL 容器失败")

    try:
        from app.services.knowledge_cleanup import recover_pending_cleanup_jobs

        recovered = recover_pending_cleanup_jobs()
        if recovered:
            logger.info("已重新投递 {} 个知识库资源清理任务", recovered)
    except Exception:
        logger.exception("启动时恢复知识库资源清理任务失败")

    cleanup_task = asyncio.create_task(run_idle_cleanup_loop())

    news_refresh_task = asyncio.create_task(run_news_refresh_loop())

    # Each research workspace owns a container. Stop idle containers and let
    # the runtime restart them in place when the workspace is opened again.
    from app.services.paper_workspace_runtime import (
        run_paper_workspace_idle_cleanup_loop,
    )

    paper_cleanup_task = asyncio.create_task(run_paper_workspace_idle_cleanup_loop())

    # 同理，每个 ARL 会话常驻一对容器。断连不等于会话结束（用户会刷新页面或
    # 改天继续），所以只能靠空闲阈值回收：停止容器而非删除，bind mount 里的
    # agent 会话状态保留，重连时原地 start 即恢复。
    from app.services.arl.runtime import run_arl_idle_cleanup_loop

    arl_cleanup_task = asyncio.create_task(run_arl_idle_cleanup_loop())

    from app.services.evolution_archive_transfers import run_archive_cleanup_loop
    from app.services.evolution_recovery import run_evolution_recovery_loop

    evolution_recovery_task = asyncio.create_task(run_evolution_recovery_loop())
    archive_cleanup_task = asyncio.create_task(run_archive_cleanup_loop())

    try:
        yield
    finally:
        cleanup_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await cleanup_task
        logger.info("code-server 空闲清理循环已停止")

        paper_cleanup_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await paper_cleanup_task
        logger.info("科研工作区空闲清理循环已停止")

        arl_cleanup_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await arl_cleanup_task
        logger.info("ARL 空闲清理循环已停止")

        news_refresh_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await news_refresh_task
        logger.info("首页资讯刷新循环已停止")

        evolution_recovery_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await evolution_recovery_task

        archive_cleanup_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await archive_cleanup_task


app = FastAPI(
    title=settings.PROJECT_NAME,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    generate_unique_id_function=custom_generate_unique_id,
    lifespan=lifespan,
)


# 注册所有 API 路由
app.include_router(api_router, prefix=settings.API_V1_STR)
