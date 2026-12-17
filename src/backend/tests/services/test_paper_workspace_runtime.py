"""Project-scoped paper container runtime contracts."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import MagicMock

from app.services import paper_workspace_runtime


def test_readable_roots_cover_the_whole_owned_project_without_the_application_or_host():
    """Source, references and derived drafts share one project search boundary."""
    assert "/workspace" in paper_workspace_runtime.READABLE_ROOTS
    assert "/app" not in paper_workspace_runtime.READABLE_ROOTS
    assert "/" not in paper_workspace_runtime.READABLE_ROOTS


class _Containers:
    """Capture Docker container creation arguments."""

    def __init__(self) -> None:
        self.kwargs: dict | None = None

    def run(self, *_args, **kwargs):
        self.kwargs = kwargs
        return SimpleNamespace(id="container-id", status="running")


def test_project_container_mounts_one_stable_owned_workspace(tmp_path) -> None:
    """Keep source and agent state in one reusable project mount."""
    workspace_id = uuid.uuid4()
    user_id = uuid.uuid4()
    containers = _Containers()
    client = SimpleNamespace(containers=containers)
    spec = paper_workspace_runtime.PaperWorkspaceExecSpec(
        workspace_id=workspace_id,
        user_id=user_id,
        host_workspace=str(tmp_path),
    )

    paper_workspace_runtime._create_workspace_container(
        spec,
        client,
        SimpleNamespace(id="image-id"),
    )

    assert containers.kwargs is not None
    assert containers.kwargs["name"] == paper_workspace_runtime.paper_workspace_container_name(
        workspace_id
    )
    assert containers.kwargs["volumes"] == {
        str(tmp_path.resolve()): {"bind": "/workspace", "mode": "rw"}
    }
    assert containers.kwargs["labels"]["llm4ad.paper-workspace-owner"] == str(user_id)
    assert containers.kwargs["command"] == ["/app/paper-agent/workspace-entrypoint.sh"]
    assert containers.kwargs["environment"] == {
        "CLAUDE_CONFIG_DIR": "/workspace/.cloudcli/.claude",
        "HOME": "/workspace/.agent-bridge",
        "LLM4AD_CLAUDE_CONFIG_DIR": "/workspace/.cloudcli/.claude",
        "LLM4AD_RUNTIME_TOKEN": paper_workspace_runtime.paper_workspace_runtime_token(workspace_id),
        "LLM4AD_SKILLS_ROOT": "/app/skills",
        "LLM4AD_WORKSPACE_ROOT": "/workspace/source",
        "SERVER_PORT": "3001",
    }
    assert containers.kwargs["healthcheck"]["test"] == [
        "CMD-SHELL",
        "python -c \"import urllib.request; urllib.request.urlopen('http://127.0.0.1:3001/health', timeout=2)\"",
    ]


def test_project_container_name_is_stable_for_the_workspace() -> None:
    """Reuse the same Docker identity across workflow stages."""
    workspace_id = uuid.uuid4()

    first = paper_workspace_runtime.paper_workspace_container_name(workspace_id)
    second = paper_workspace_runtime.paper_workspace_container_name(str(workspace_id))

    assert first == second
    assert "-" not in first.removeprefix("llm4ad-paper-workspace-")


def test_protocol_adapter_shares_workspace_network_without_exposing_credentials() -> None:
    """Keep the adapter loopback-only and label it without its scoped token."""
    workspace_id = uuid.uuid4()
    user_id = uuid.uuid4()
    containers = _Containers()
    client = SimpleNamespace(containers=containers)
    spec = paper_workspace_runtime.PaperProtocolAdapterSpec(
        workspace_id=workspace_id,
        user_id=user_id,
        upstream_base_url="http://backend:8000/api/v1/llm4ad/llm-proxy",
        upstream_api_key="scoped-gateway-token",
        upstream_model="gpt-5",
        upstream_api_format="openai_chat",
    )

    paper_workspace_runtime._create_protocol_adapter_container(
        spec,
        client,
        SimpleNamespace(id="image-id"),
        SimpleNamespace(id="workspace-container-id"),
    )

    assert containers.kwargs is not None
    assert containers.kwargs["network_mode"] == "container:workspace-container-id"
    assert containers.kwargs["read_only"] is True
    assert containers.kwargs["cap_drop"] == ["ALL"]
    assert containers.kwargs["environment"]["LLM4AD_UPSTREAM_API_FORMAT"] == "openai_chat"
    assert containers.kwargs["environment"]["LLM4AD_UPSTREAM_API_KEY"] == "scoped-gateway-token"
    assert "scoped-gateway-token" not in str(containers.kwargs["labels"])
    assert "127.0.0.1:17821/health" in containers.kwargs["healthcheck"]["test"][1]


def test_protocol_adapter_ready_uses_internal_docker_health() -> None:
    """Do not expose the loopback adapter port merely to probe readiness."""

    class _HealthyAdapter:
        attrs = {"State": {"Status": "running", "Health": {"Status": "starting"}}}

        def reload(self) -> None:
            self.attrs = {"State": {"Status": "running", "Health": {"Status": "healthy"}}}

    paper_workspace_runtime.wait_paper_protocol_adapter_ready(_HealthyAdapter(), timeout=0.1)


class _Removable:
    """Record one container's image and whether it was removed."""

    def __init__(self, name: str, image: str) -> None:
        self.name = name
        self.attrs = {"Image": image}
        self.removed = False

    def remove(self, **_kwargs) -> None:
        self.removed = True


def _reconcile_with(monkeypatch, containers: list[_Removable], *, image_id: str | None) -> int:
    """Run the startup reconcile against a faked Docker client."""

    class _Images:
        def get(self, _reference: str):
            if image_id is None:
                raise paper_workspace_runtime.ImageNotFound(_reference)
            return SimpleNamespace(id=image_id)

    class _Containers:
        def list(self, **_kwargs):
            return containers

    monkeypatch.setattr(
        paper_workspace_runtime,
        "get_docker_client",
        lambda: SimpleNamespace(images=_Images(), containers=_Containers()),
    )
    return paper_workspace_runtime.reconcile_paper_workspace_containers()


def test_startup_reconcile_replaces_containers_on_a_superseded_image(monkeypatch) -> None:
    """A rebuilt image must reach workspaces nobody has reopened yet.

    The agent service is baked into the image, so a container outliving its
    image keeps executing old code. Recreate-on-session-open alone leaves
    those containers in place until someone happens to open one.
    """
    stale = _Removable("llm4ad-paper-workspace-stale", "sha256:old")
    current = _Removable("llm4ad-paper-workspace-current", "sha256:new")

    removed = _reconcile_with(monkeypatch, [stale, current], image_id="sha256:new")

    assert removed == 1
    assert stale.removed is True
    assert current.removed is False


def test_startup_reconcile_leaves_containers_on_the_current_image_alone(monkeypatch) -> None:
    """A routine restart must not interrupt work that is still valid."""
    running = _Removable("llm4ad-paper-workspace-a", "sha256:new")

    removed = _reconcile_with(monkeypatch, [running], image_id="sha256:new")

    assert removed == 0
    assert running.removed is False


def test_startup_reconcile_skips_when_the_image_is_not_built_yet(monkeypatch) -> None:
    """No image means nothing can be stale against it; report no removals."""
    existing = _Removable("llm4ad-paper-workspace-a", "sha256:old")

    removed = _reconcile_with(monkeypatch, [existing], image_id=None)

    assert removed == 0
    assert existing.removed is False


class _Stoppable:
    """One workspace container the idle sweep may stop."""

    def __init__(self, name: str, status: str = "running") -> None:
        self.name = name
        self.status = status
        self.stop_calls = 0
        self.refuses_to_stop = False

    def stop(self, **_kwargs) -> None:
        self.stop_calls += 1
        if self.refuses_to_stop:
            raise RuntimeError("container refused to stop")
        self.status = "exited"


class _IdleHarness:
    """Wire the idle sweep to fakes for its Redis, DB and Docker edges."""

    def __init__(self, monkeypatch):
        self.retracked: list[str] = []
        self.idle: list[str] = []
        self.busy: list[str] = []
        self.containers: dict[str, _Stoppable] = {}
        self.redis_error = False
        self.db_error = False

        def pop_idle(_threshold):
            if self.redis_error:
                raise RuntimeError("redis unavailable")
            pending, self.idle = self.idle, []
            return pending

        def touch(workspace_id, _ts=None):
            self.retracked.append(str(workspace_id))

        monkeypatch.setattr(paper_workspace_runtime, "pop_idle_paper_workspaces", pop_idle)
        monkeypatch.setattr(paper_workspace_runtime, "touch_paper_workspace_active", touch)

        harness = self

        class _Db:
            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def exec(self, _statement):
                if harness.db_error:
                    raise RuntimeError("database unavailable")

                class _Result:
                    def all(self):
                        return list(harness.busy)

                return _Result()

        monkeypatch.setattr(paper_workspace_runtime, "get_db_session", _Db)

        class _Containers:
            def get(self, name):
                if name not in harness.containers:
                    raise paper_workspace_runtime.NotFound(name)
                return harness.containers[name]

        monkeypatch.setattr(
            paper_workspace_runtime,
            "get_docker_client",
            lambda: SimpleNamespace(containers=_Containers()),
        )

    def add_running(self, workspace_id, status: str = "running") -> _Stoppable:
        name = paper_workspace_runtime.paper_workspace_container_name(workspace_id)
        container = _Stoppable(name, status)
        self.containers[name] = container
        return container


def test_idle_sweep_stops_a_quiet_workspace_container(monkeypatch) -> None:
    """A workspace nobody is working in gives its memory and CPU back."""
    harness = _IdleHarness(monkeypatch)
    workspace_id = str(uuid.uuid4())
    container = harness.add_running(workspace_id)
    harness.idle = [workspace_id]

    assert paper_workspace_runtime.stop_idle_paper_workspace_containers() == 1
    assert container.status == "exited"


def test_idle_sweep_leaves_a_workspace_with_a_run_in_flight(monkeypatch) -> None:
    """Stopping a mid-stage container kills the agent process inside it.

    The activity timestamp alone cannot carry this: it is written when a stage
    opens and when a result is published, so a stage running longer than the
    idle window would look quiet while it is still working.
    """
    harness = _IdleHarness(monkeypatch)
    workspace_id = str(uuid.uuid4())
    container = harness.add_running(workspace_id)
    harness.idle = [workspace_id]
    harness.busy = [workspace_id]

    assert paper_workspace_runtime.stop_idle_paper_workspace_containers() == 0
    assert container.status == "running"
    # Re-tracked, so it is not re-examined on every pass until it goes quiet
    # again rather than being treated as idle each time.
    assert harness.retracked == [workspace_id]


def test_idle_sweep_leaves_containers_alone_when_run_state_is_unknown(monkeypatch) -> None:
    """A database failure must not be read as "nothing is running"."""
    harness = _IdleHarness(monkeypatch)
    workspace_id = str(uuid.uuid4())
    container = harness.add_running(workspace_id)
    harness.idle = [workspace_id]
    harness.db_error = True

    assert paper_workspace_runtime.stop_idle_paper_workspace_containers() == 0
    assert container.status == "running"
    assert harness.retracked == [workspace_id]


def test_idle_sweep_skips_containers_that_are_already_stopped(monkeypatch) -> None:
    """Re-stopping a stopped container is pointless work."""
    harness = _IdleHarness(monkeypatch)
    workspace_id = str(uuid.uuid4())
    container = harness.add_running(workspace_id, status="exited")
    harness.idle = [workspace_id]

    assert paper_workspace_runtime.stop_idle_paper_workspace_containers() == 0
    assert container.stop_calls == 0


def test_idle_sweep_tolerates_a_deleted_workspace_and_a_failing_stop(monkeypatch) -> None:
    """One bad candidate must not abort the whole sweep."""
    harness = _IdleHarness(monkeypatch)
    stubborn = str(uuid.uuid4())
    healthy = str(uuid.uuid4())
    stubborn_container = harness.add_running(stubborn)
    stubborn_container.refuses_to_stop = True
    healthy_container = harness.add_running(healthy)
    # The middle id has no container: its workspace was deleted.
    harness.idle = [stubborn, str(uuid.uuid4()), healthy]

    assert paper_workspace_runtime.stop_idle_paper_workspace_containers() == 1
    assert stubborn_container.status == "running"
    assert healthy_container.status == "exited"


def test_idle_sweep_returns_zero_when_activity_cannot_be_read(monkeypatch) -> None:
    """Losing Redis degrades to "reclaim nothing", never to a crash."""
    harness = _IdleHarness(monkeypatch)
    workspace_id = str(uuid.uuid4())
    harness.add_running(workspace_id)
    harness.idle = [workspace_id]
    harness.redis_error = True

    assert paper_workspace_runtime.stop_idle_paper_workspace_containers() == 0


def test_runtime_prepares_description_only_workspace_before_start(monkeypatch, tmp_path):
    """The unprivileged runtime can create its home without a source upload."""
    root = tmp_path / "new-workspace"
    source = root / "source"
    source.mkdir(parents=True)
    root.chmod(0o755)
    source.chmod(0o755)

    class Containers(_Containers):
        def get(self, _name):
            raise paper_workspace_runtime.NotFound("No container yet")

        def run(self, *args, **kwargs):
            assert root.stat().st_mode & 0o002
            assert source.stat().st_mode & 0o002
            return super().run(*args, **kwargs)

    client = SimpleNamespace(
        containers=Containers(),
        images=SimpleNamespace(get=lambda _name: SimpleNamespace(id="image-id")),
    )
    monkeypatch.setattr(paper_workspace_runtime, "get_docker_client", lambda: client)
    redis = MagicMock()
    monkeypatch.setattr(paper_workspace_runtime, "get_sync_redis", lambda: redis)
    spec = paper_workspace_runtime.PaperWorkspaceExecSpec(uuid.uuid4(), uuid.uuid4(), str(root))
    paper_workspace_runtime.ensure_paper_workspace_container(spec)
    redis.lock.assert_called_once_with(
        f"llm4ad:paper-runtime:workspace-lock:{spec.workspace_id}",
        timeout=60,
        blocking_timeout=30,
    )
    redis.lock.return_value.__enter__.assert_called_once()


def test_preparing_runtime_paths_preserves_readonly_review_evidence(tmp_path):
    """Only managed writable paths change; immutable reviews stay read-only."""
    root = tmp_path / "workspace"
    evidence = root / ".research/reviews/reviewer.md"
    evidence.parent.mkdir(parents=True)
    evidence.write_text("Original review")
    evidence.chmod(0o444)
    paper_workspace_runtime.prepare_paper_workspace_path(root)
    paper_workspace_runtime.prepare_paper_workspace_path(root / "source")
    assert evidence.read_text() == "Original review"
    assert evidence.stat().st_mode & 0o777 == 0o444


def test_bridge_start_preserves_historical_native_data_and_manual_source(monkeypatch, tmp_path):
    """Changing the service home leaves native resumes and unsaved author files intact."""
    files = {
        ".cloudcli/auth.db": b"historical session mapping",
        ".cloudcli/.claude/projects/project/conversation.jsonl": b'{"uuid":"native-message"}\n',
        ".agent-bridge/state.sqlite3": b"existing durable bridge state",
        "source/proposal.md": b"Uncommitted author changes\n",
    }
    for relative, content in files.items():
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        path.chmod(0o444)

    class Containers(_Containers):
        """Create the service without touching its persisted mount."""

        def get(self, _name):
            raise paper_workspace_runtime.NotFound("No container yet")

    client = SimpleNamespace(
        containers=Containers(),
        images=SimpleNamespace(get=lambda _name: SimpleNamespace(id="image-id")),
    )
    monkeypatch.setattr(paper_workspace_runtime, "get_docker_client", lambda: client)
    monkeypatch.setattr(paper_workspace_runtime, "get_sync_redis", lambda: MagicMock())
    paper_workspace_runtime.ensure_paper_workspace_container(
        paper_workspace_runtime.PaperWorkspaceExecSpec(uuid.uuid4(), uuid.uuid4(), str(tmp_path)),
    )
    for relative, content in files.items():
        path = tmp_path / relative
        assert path.read_bytes() == content
        assert path.stat().st_mode & 0o777 == 0o444
