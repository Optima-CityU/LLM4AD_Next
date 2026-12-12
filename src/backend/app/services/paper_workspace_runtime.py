"""Persistent project-scoped container runtime for research workspaces."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

from docker.errors import ImageNotFound, NotFound
from loguru import logger
from sqlmodel import select

from app import models
from app.core.config import settings
from app.core.constants import DOCKER_NETWORK_NAME
from app.core.db import get_db_session
from app.core.docker import get_docker_client
from app.core.redis import get_sync_redis, pop_idle_paper_workspaces, touch_paper_workspace_active
from app.services.container_service import resolve_host_path

_CONTAINER_WORKSPACE = "/workspace"
_PAPER_WORKSPACE_LABEL = "llm4ad.paper-workspace"
_PAPER_WORKSPACE_OWNER_LABEL = "llm4ad.paper-workspace-owner"
_PAPER_WORKSPACE_NAME_PREFIX = "llm4ad-paper-workspace-"
_PAPER_PROTOCOL_ADAPTER_LABEL = "llm4ad.paper-protocol-adapter"
_PAPER_PROTOCOL_ADAPTER_NAME_PREFIX = "llm4ad-paper-protocol-adapter-"
_AGENT_BRIDGE_PORT = 3001
PAPER_PROTOCOL_ADAPTER_PORT = 17821

# Container paths that a research stage reads besides its own source tree.
# Exported because the runtime profile and the container environment both have
# to agree on them: the profile decides what the stage's file tools may open,
# and the environment decides where those things actually live. If the two
# drift, the stage is denied the very files it was given.
CONTAINER_SOURCE_ROOT = f"{_CONTAINER_WORKSPACE}/source"
CONTAINER_RUNTIME_HOME = f"{_CONTAINER_WORKSPACE}/.agent-bridge"
# Preserve the native SDK data location for existing conversation resumes.
CONTAINER_CLAUDE_CONFIG_DIR = f"{_CONTAINER_WORKSPACE}/.cloudcli/.claude"
CONTAINER_RESEARCH_ROOT = f"{_CONTAINER_WORKSPACE}/.research"
CONTAINER_SKILLS_ROOT = "/app/skills"

# Roots every research stage may read. Writing stays limited to the paths each
# stage owns; reading is broad because a stage must build on the earlier stages'
# output, follow its own skill files, and consult the documents the runtime
# hands it — none of which live under the source tree it was assigned.
READABLE_ROOTS = (
    _CONTAINER_WORKSPACE,
    CONTAINER_RUNTIME_HOME,
    CONTAINER_CLAUDE_CONFIG_DIR,
    CONTAINER_RESEARCH_ROOT,
    CONTAINER_SKILLS_ROOT,
)


def paper_workspace_container_name(workspace_id: uuid.UUID | str) -> str:
    """Return the stable Docker container name for one research workspace."""
    return f"{_PAPER_WORKSPACE_NAME_PREFIX}{str(workspace_id).replace('-', '')}"


def paper_protocol_adapter_container_name(workspace_id: uuid.UUID | str) -> str:
    """Return the stable protocol-adapter name for one research workspace."""
    return f"{_PAPER_PROTOCOL_ADAPTER_NAME_PREFIX}{str(workspace_id).replace('-', '')}"


def paper_workspace_runtime_token(workspace_id: uuid.UUID | str) -> str:
    """Derive the private service token for one workspace runtime."""
    message = f"paper-runtime:{workspace_id}".encode()
    return hmac.new(settings.SECRET_KEY.encode(), message, hashlib.sha256).hexdigest()


def prepare_paper_workspace_path(path: Path, *, recursive: bool = False) -> None:
    """Make managed runtime paths writable using the source-upload convention.

    Args:
        path: Backend-visible workspace directory to prepare.
        recursive: Also prepare newly seeded editable files and directories.
    """
    if path.is_symlink():
        raise ValueError("Research workspace directory cannot be a symbolic link")
    path.mkdir(parents=True, exist_ok=True)
    for entry in [path, *path.rglob("*")] if recursive else [path]:
        if entry.is_symlink():
            continue
        entry.chmod(0o777 if entry.is_dir() else (entry.stat().st_mode & 0o111) | 0o666)
        try:
            os.chown(entry, 65534, 65534)
        except PermissionError:
            pass


@dataclass(frozen=True, slots=True)
class PaperWorkspaceExecSpec:
    """Describe one persistent native research workspace container.

    `host_workspace` is the workspace directory as seen *inside this backend
    container* (a `DOCKER_PROJECT_HOME` path). It is translated to the
    corresponding host path when the bind mount is created, because the daemon
    resolves mount sources on the host, not in this namespace.
    """

    workspace_id: uuid.UUID
    user_id: uuid.UUID
    host_workspace: str


@dataclass(frozen=True, slots=True)
class PaperProtocolAdapterSpec:
    """Describe one ephemeral cc-switch adapter for a research workspace."""

    workspace_id: uuid.UUID
    user_id: uuid.UUID
    upstream_base_url: str
    upstream_api_key: str
    upstream_model: str
    upstream_api_format: str


def _container_mount_matches(container, host_workspace: str) -> bool:
    # The bind source a container records is the host path, so compare against
    # the host form of the requested workspace — see `_create_workspace_container`.
    expected = str(Path(resolve_host_path(host_workspace)).resolve())
    for mount in container.attrs.get("Mounts", []):
        if mount.get("Destination") == _CONTAINER_WORKSPACE:
            try:
                return str(Path(str(mount.get("Source") or "")).resolve()) == expected
            except OSError:
                return False
    return False


def _create_workspace_container(spec: PaperWorkspaceExecSpec, client, image):
    health_command = (
        'python -c "import urllib.request; '
        "urllib.request.urlopen('http://127.0.0.1:3001/health', timeout=2)\""
    )
    # `spec.host_workspace` is a path in this container's namespace, but the bind
    # source is resolved by the host daemon, so it has to be translated when
    # HOST_PROJECT_HOME and DOCKER_PROJECT_HOME differ. Getting this wrong mounts
    # a directory that only exists as an auto-created empty folder on the host:
    # the runtime starts as uid 65534 with nowhere to write its home and crash
    # loops, which surfaces as the session endpoint timing out.
    host_workspace = str(Path(resolve_host_path(spec.host_workspace)).resolve())
    return client.containers.run(
        image.id,
        name=paper_workspace_container_name(spec.workspace_id),
        command=["/app/paper-agent/workspace-entrypoint.sh"],
        working_dir=CONTAINER_SOURCE_ROOT,
        user="65534:65534",
        detach=True,
        network=DOCKER_NETWORK_NAME,
        restart_policy={"Name": "unless-stopped"},
        security_opt=["no-new-privileges"],
        mem_limit=settings.KNOWLEDGE_PARSER_MEMORY_LIMIT,
        nano_cpus=int(settings.KNOWLEDGE_PARSER_CPU_LIMIT * 1e9),
        environment={
            "CLAUDE_CONFIG_DIR": CONTAINER_CLAUDE_CONFIG_DIR,
            "HOME": CONTAINER_RUNTIME_HOME,
            "LLM4AD_CLAUDE_CONFIG_DIR": CONTAINER_CLAUDE_CONFIG_DIR,
            "LLM4AD_RUNTIME_TOKEN": paper_workspace_runtime_token(spec.workspace_id),
            "LLM4AD_SKILLS_ROOT": CONTAINER_SKILLS_ROOT,
            "LLM4AD_WORKSPACE_ROOT": CONTAINER_SOURCE_ROOT,
            "SERVER_PORT": str(_AGENT_BRIDGE_PORT),
        },
        healthcheck={
            "test": ["CMD-SHELL", health_command],
            "interval": 10_000_000_000,
            "timeout": 3_000_000_000,
            "retries": 6,
            "start_period": 20_000_000_000,
        },
        volumes={
            host_workspace: {
                "bind": _CONTAINER_WORKSPACE,
                "mode": "rw",
            }
        },
        labels={
            _PAPER_WORKSPACE_LABEL: str(spec.workspace_id),
            _PAPER_WORKSPACE_OWNER_LABEL: str(spec.user_id),
        },
    )


def _remove_protocol_adapter(client, workspace_id: uuid.UUID | str) -> bool:
    """Remove a workspace protocol adapter when it exists."""
    try:
        adapter = client.containers.get(paper_protocol_adapter_container_name(workspace_id))
    except NotFound:
        return False
    adapter.remove(force=True, v=True)
    return True


def _stop_protocol_adapter(client, workspace_id: uuid.UUID | str) -> bool:
    """Stop a workspace protocol adapter while retaining no credential state."""
    try:
        adapter = client.containers.get(paper_protocol_adapter_container_name(workspace_id))
    except NotFound:
        return False
    if adapter.status == "running":
        adapter.stop(timeout=5)
    return True


def _create_protocol_adapter_container(
    spec: PaperProtocolAdapterSpec,
    client,
    image,
    workspace_container,
):
    """Create an isolated cc-switch process sharing only workspace networking."""
    health_command = (
        'python -c "import urllib.request; '
        f"urllib.request.urlopen('http://127.0.0.1:{PAPER_PROTOCOL_ADAPTER_PORT}/health', timeout=2)\""
    )
    return client.containers.run(
        image.id,
        name=paper_protocol_adapter_container_name(spec.workspace_id),
        command=["python", "/app/paper-agent/protocol_adapter.py"],
        user="65534:65534",
        detach=True,
        network_mode=f"container:{workspace_container.id}",
        restart_policy={"Name": "no"},
        read_only=True,
        tmpfs={"/tmp": "rw,noexec,nosuid,size=64m"},
        cap_drop=["ALL"],
        security_opt=["no-new-privileges"],
        mem_limit="256m",
        nano_cpus=250_000_000,
        environment=_protocol_adapter_environment(spec),
        healthcheck={
            "test": ["CMD-SHELL", health_command],
            "interval": 2_000_000_000,
            "timeout": 2_000_000_000,
            "retries": 15,
            "start_period": 2_000_000_000,
        },
        labels={
            _PAPER_PROTOCOL_ADAPTER_LABEL: str(spec.workspace_id),
            _PAPER_WORKSPACE_OWNER_LABEL: str(spec.user_id),
        },
    )


def _protocol_adapter_environment(spec: PaperProtocolAdapterSpec) -> dict[str, str]:
    """Describe the private adapter binding without publishing it in labels."""
    return {
        "CC_SWITCH_CONFIG_DIR": "/tmp/llm4ad-paper-protocol-adapter",
        "HOME": "/tmp/llm4ad-paper-protocol-adapter/home",
        "LLM4AD_PROTOCOL_PROXY_PORT": str(PAPER_PROTOCOL_ADAPTER_PORT),
        "LLM4AD_UPSTREAM_API_FORMAT": spec.upstream_api_format,
        "LLM4AD_UPSTREAM_API_KEY": spec.upstream_api_key,
        "LLM4AD_UPSTREAM_BASE_URL": spec.upstream_base_url,
        "LLM4AD_UPSTREAM_MODEL": spec.upstream_model,
    }


def _protocol_adapter_matches(adapter, spec, image, workspace_container) -> bool:
    """Recognize the exact owned binding that another viewer may already use."""
    attrs = adapter.attrs
    config = attrs.get("Config", {})
    labels = config.get("Labels", {}) or {}
    environment = dict(item.split("=", 1) for item in config.get("Env", []) if "=" in item)
    return (
        attrs.get("Image") == image.id
        and labels.get(_PAPER_PROTOCOL_ADAPTER_LABEL) == str(spec.workspace_id)
        and labels.get(_PAPER_WORKSPACE_OWNER_LABEL) == str(spec.user_id)
        and attrs.get("HostConfig", {}).get("NetworkMode") == f"container:{workspace_container.id}"
        and attrs.get("State", {}).get("Health", {}).get("Status") != "unhealthy"
        and all(
            environment.get(key) == value
            for key, value in _protocol_adapter_environment(spec).items()
        )
    )


def ensure_paper_protocol_adapter(
    spec: PaperProtocolAdapterSpec,
    workspace_container,
):
    """Reuse a matching proxy so another viewer cannot interrupt its requests.

    Args:
        spec: Owned model binding; credentials remain private container state.
        workspace_container: Workspace whose loopback network hosts the proxy.

    Returns:
        The matching running adapter, restarted adapter, or a new replacement.
    """
    if spec.upstream_api_format not in {"anthropic", "openai_chat"}:
        raise ValueError("Unsupported paper protocol adapter format")
    client = get_docker_client()
    try:
        image = client.images.get(settings.KNOWLEDGE_PARSER_IMAGE)
    except ImageNotFound as exc:
        raise ImageNotFound(
            f"Paper adapter image {settings.KNOWLEDGE_PARSER_IMAGE} is not available"
        ) from exc
    # Redis owns the cross-worker lease; a page-open race must not create or
    # delete another viewer's container between inspection and creation.
    with get_sync_redis().lock(
        f"llm4ad:paper-runtime:adapter-lock:{spec.workspace_id}",
        timeout=60,
        blocking_timeout=30,
    ):
        try:
            adapter = client.containers.get(
                paper_protocol_adapter_container_name(spec.workspace_id)
            )
            adapter.reload()
        except NotFound:
            adapter = None
        if adapter is not None and _protocol_adapter_matches(
            adapter, spec, image, workspace_container
        ):
            if adapter.attrs.get("State", {}).get("Status") != "running":
                adapter.start()
            return adapter
        _remove_protocol_adapter(client, spec.workspace_id)
        return _create_protocol_adapter_container(spec, client, image, workspace_container)


def wait_paper_protocol_adapter_ready(container, *, timeout: float = 30.0) -> None:
    """Wait for Docker's internal health probe without exposing the loopback port."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        container.reload()
        state = container.attrs.get("State", {})
        health = state.get("Health", {}).get("Status")
        if health == "healthy":
            return
        if state.get("Status") in {"dead", "exited"} or health == "unhealthy":
            raise RuntimeError("Research protocol adapter failed to start")
        time.sleep(0.25)
    raise TimeoutError("Research protocol adapter did not become ready in time")


def reconcile_paper_workspace_containers() -> int:
    """Replace workspace services left on a superseded runtime image.

    Deployment checks for active runs before switching images. Persistent source,
    journal and native Claude history are bind-mounted and survive replacement.
    Routine backend restarts keep containers whose image still matches.

    Returns:
        Number of superseded containers removed.
    """
    try:
        client = get_docker_client()
    except Exception:
        logger.exception("科研工作区容器对账失败：无法连接 Docker")
        return 0

    try:
        current_image = client.images.get(settings.KNOWLEDGE_PARSER_IMAGE)
    except ImageNotFound:
        # Nothing to compare against, and no container can be stale relative to
        # an image that does not exist yet. The next session start reports the
        # missing image, which is the clearer error for the user to act on.
        logger.warning("科研工作区容器对账跳过：镜像 {} 不存在", settings.KNOWLEDGE_PARSER_IMAGE)
        return 0

    removed = 0
    try:
        containers = client.containers.list(
            all=True,
            filters={"name": _PAPER_WORKSPACE_NAME_PREFIX},
        )
        for container in containers:
            if container.attrs.get("Image") == current_image.id:
                continue
            logger.info("科研工作区容器 {} 运行的是已淘汰的镜像，正在重建", container.name)
            workspace_id = (
                container.attrs.get("Config", {}).get("Labels", {}).get(_PAPER_WORKSPACE_LABEL)
            )
            if workspace_id:
                _remove_protocol_adapter(client, workspace_id)
            container.remove(force=True, v=True)
            removed += 1
    except Exception:
        logger.exception("科研工作区容器对账失败")
    if removed:
        logger.info("已重建 {} 个科研工作区容器", removed)
    return removed


def ensure_paper_workspace_container(spec: PaperWorkspaceExecSpec):
    """Start or recreate the stable container for one research workspace."""
    workspace = Path(spec.host_workspace)
    prepare_paper_workspace_path(workspace)
    prepare_paper_workspace_path(workspace / "source")
    prepare_paper_workspace_path(workspace / ".research")
    prepare_paper_workspace_path(workspace / ".research" / "drafts")
    draft = workspace / "source" / "draft"
    if draft.is_dir():
        prepare_paper_workspace_path(draft, recursive=True)
    client = get_docker_client()
    try:
        image = client.images.get(settings.KNOWLEDGE_PARSER_IMAGE)
    except ImageNotFound as exc:
        raise ImageNotFound(
            f"Paper workspace image {settings.KNOWLEDGE_PARSER_IMAGE} is not available"
        ) from exc

    with get_sync_redis().lock(
        f"llm4ad:paper-runtime:workspace-lock:{spec.workspace_id}",
        timeout=60,
        blocking_timeout=30,
    ):
        name = paper_workspace_container_name(spec.workspace_id)
        try:
            container = client.containers.get(name)
            container.reload()
            labels = container.attrs.get("Config", {}).get("Labels", {}) or {}
            valid_identity = labels.get(_PAPER_WORKSPACE_LABEL) == str(
                spec.workspace_id
            ) and labels.get(_PAPER_WORKSPACE_OWNER_LABEL) == str(spec.user_id)
            current_image_id = container.attrs.get("Image")
            if (
                not valid_identity
                or current_image_id != image.id
                or not _container_mount_matches(container, spec.host_workspace)
            ):
                _remove_protocol_adapter(client, spec.workspace_id)
                container.remove(force=True, v=True)
                container = _create_workspace_container(spec, client, image)
            elif container.status != "running":
                container.start()
                container.reload()
        except NotFound:
            container = _create_workspace_container(spec, client, image)
        return container


def paper_workspace_runtime_needs_restart(workspace_id: uuid.UUID | str) -> bool:
    """Check whether a workspace or its model protocol adapter has stopped."""
    client = get_docker_client()
    for name in (
        paper_workspace_container_name(workspace_id),
        paper_protocol_adapter_container_name(workspace_id),
    ):
        try:
            container = client.containers.get(name)
        except NotFound:
            return True
        state = container.attrs.get("State", {})
        if container.status != "running" or state.get("Health", {}).get("Status") == "unhealthy":
            return True
    return False


def stop_paper_workspace_container(
    workspace_id: uuid.UUID | str,
    *,
    remove: bool = False,
) -> bool:
    """Stop a project container and optionally remove its disposable shell."""
    client = get_docker_client()
    try:
        container = client.containers.get(paper_workspace_container_name(workspace_id))
    except NotFound:
        if remove:
            _remove_protocol_adapter(client, workspace_id)
        return False
    try:
        if remove:
            _remove_protocol_adapter(client, workspace_id)
            container.remove(force=True, v=True)
        elif container.status == "running":
            _stop_protocol_adapter(client, workspace_id)
            container.stop(timeout=5)
        return True
    except Exception:  # noqa: BLE001
        logger.exception("Could not stop paper workspace container {}", workspace_id)
        return False


def _workspaces_with_inflight_runs(workspace_ids: list[str]) -> set[str]:
    """Return which of the given workspace ids have a stage run in flight.

    A run's container must never be reclaimed underneath it: stopping the
    container kills the agent process inside it, and the work is lost with no
    way to resume. The activity timestamp cannot carry this on its own — it is
    written when a stage opens and when a result is published, so a stage that
    runs long enough to cross the idle threshold would be stopped mid-run.

    Returns an empty set when the lookup fails, which deliberately favours
    leaving containers running over stopping one that is mid-stage.
    """
    if not workspace_ids:
        return set()
    try:
        parsed = [uuid.UUID(value) for value in workspace_ids]
    except ValueError:
        logger.warning("科研工作区空闲回收：跳过无法解析的工作区 ID {}", workspace_ids)
        return set()
    try:
        with get_db_session() as db:
            rows = db.exec(
                select(models.PaperAgentRun.workspace_id).where(
                    models.PaperAgentRun.workspace_id.in_(parsed),
                    models.PaperAgentRun.status.in_(
                        [
                            models.PaperAgentRunStatus.PENDING.value,
                            models.PaperAgentRunStatus.RUNNING.value,
                        ]
                    ),
                )
            ).all()
    except Exception:  # noqa: BLE001
        logger.exception("科研工作区空闲回收失败：无法查询进行中的阶段")
        # Fail safe: treat every candidate as busy rather than stopping a run
        # that might be in progress.
        return set(workspace_ids)
    return {str(workspace_id) for workspace_id in rows}


def stop_idle_paper_workspace_containers() -> int:
    """Stop containers for research workspaces that have gone quiet.

    One container per workspace is inherent to the design — the source root, the
    stage write boundary and the session directory are all fixed when the
    container is created, so several workspaces cannot share one. The count
    therefore grows with the number of topics a user keeps, and nothing else
    reclaims them: removal only happens when a workspace is deleted.

    Stopping is the right reclamation, not removing. The source tree is a bind
    mount, so nothing is lost, and `ensure_paper_workspace_container` already
    restarts a stopped container rather than recreating it, which keeps the
    user's session. A stopped container costs no memory and no CPU, so an
    inactive topic stops consuming the budget its idle limit reserves.

    Returns:
        How many containers were stopped.
    """
    threshold = time.time() - settings.PAPER_WORKSPACE_IDLE_TIMEOUT_SECONDS
    try:
        idle_workspaces = pop_idle_paper_workspaces(threshold)
    except Exception:  # noqa: BLE001
        logger.exception("科研工作区空闲回收失败：无法读取活跃时间")
        return 0

    # A workspace whose stage is still running is busy no matter what its
    # activity timestamp says, so it is re-tracked as active and left alone.
    busy = _workspaces_with_inflight_runs(idle_workspaces)
    for workspace_id in sorted(busy):
        try:
            touch_paper_workspace_active(workspace_id)
        except Exception:  # noqa: BLE001
            logger.exception("科研工作区空闲回收：重新标记活跃失败 {}", workspace_id)

    stopped = 0
    for workspace_id in idle_workspaces:
        if workspace_id in busy:
            continue
        try:
            container = get_docker_client().containers.get(
                paper_workspace_container_name(workspace_id)
            )
        except NotFound:
            # Already gone (deleted workspace, or never created). Nothing to stop
            # and nothing to re-track: the next session start recreates it.
            continue
        except Exception:  # noqa: BLE001
            logger.exception("科研工作区空闲回收失败：无法查询容器 {}", workspace_id)
            continue
        if container.status != "running":
            continue
        try:
            _stop_protocol_adapter(get_docker_client(), workspace_id)
            container.stop(timeout=5)
        except Exception:  # noqa: BLE001
            logger.exception("停止空闲科研工作区容器失败: {}", container.name)
            continue
        stopped += 1
        logger.info("已停止空闲科研工作区容器: {}", container.name)
    return stopped


async def run_paper_workspace_idle_cleanup_loop() -> None:
    """Periodically stop idle research workspace containers.

    Runs as a background task started at application startup and cancelled on
    shutdown, mirroring the code-server cleanup loop. Exceptions are logged and
    swallowed so a transient Docker or Redis failure cannot kill the loop.
    """
    interval = settings.PAPER_WORKSPACE_CLEANUP_INTERVAL_SECONDS
    logger.info(
        "启动科研工作区空闲清理循环（间隔 {}s，空闲阈值 {}s）",
        interval,
        settings.PAPER_WORKSPACE_IDLE_TIMEOUT_SECONDS,
    )
    while True:
        try:
            await asyncio.to_thread(stop_idle_paper_workspace_containers)
        except Exception as exc:  # noqa: BLE001
            logger.warning("科研工作区空闲清理任务异常: {}", exc)
        await asyncio.sleep(interval)


def handle_host(workspace_id: uuid.UUID | str) -> str:
    """Return the project container's stable Docker-network hostname."""
    return paper_workspace_container_name(workspace_id)
