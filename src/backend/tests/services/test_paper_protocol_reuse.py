"""Keep shared research model connections stable when multiple viewers open them."""

import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from types import SimpleNamespace

import pytest
from docker.errors import NotFound

from app.services import paper_workspace_runtime as runtime


@pytest.fixture
def adapters(monkeypatch):
    """Model Docker lifecycle and cross-worker lock ownership without real services."""
    state = SimpleNamespace(current=None, created=0, removed=0, started=0, locks={}, lock_keys=[])

    class Adapter:
        """Expose the Docker identity, runtime config and process state."""

        def __init__(self, image, options):
            self.attrs = {
                "Image": image,
                "Config": {"Env": [f"{key}={value}" for key, value in options["environment"].items()],
                           "Labels": options["labels"]},
                "HostConfig": {"NetworkMode": options["network_mode"]},
                "State": {"Status": "running", "Health": {"Status": "healthy"}},
            }

        def reload(self):
            """Keep the current fake Docker state."""

        def start(self):
            """Restart an otherwise matching idle adapter."""
            state.started += 1
            self.attrs["State"]["Status"] = "running"

        def remove(self, **_kwargs):
            """Forget only the adapter currently owned by the fake daemon."""
            state.removed += 1
            if state.current is self:
                state.current = None

    def get(_name):
        if state.current is None:
            raise NotFound("No adapter")
        return state.current

    def run(image, **kwargs):
        state.created += 1
        state.current = Adapter(image, kwargs)
        return state.current

    def lock(key, **kwargs):
        assert kwargs["timeout"] >= 30
        assert kwargs["blocking_timeout"] > 0
        state.lock_keys.append(key)
        return state.locks.setdefault(key, threading.RLock())

    client = SimpleNamespace(images=SimpleNamespace(get=lambda _image: SimpleNamespace(id="runtime-image")),
                             containers=SimpleNamespace(get=get, run=run))
    monkeypatch.setattr(runtime, "get_docker_client", lambda: client)
    monkeypatch.setattr(runtime, "get_sync_redis", lambda: SimpleNamespace(lock=lock))
    state.spec = runtime.PaperProtocolAdapterSpec(
        workspace_id=uuid.uuid4(), user_id=uuid.uuid4(), upstream_base_url="http://backend:8000/api/v1/llmproxy",
        upstream_api_key="fixture-scoped-token", upstream_model="model", upstream_api_format="openai_chat",
    )
    state.workspace = SimpleNamespace(id="workspace-container")
    return state


def test_reopening_the_same_binding_keeps_its_inflight_connection(adapters):
    """A second viewer must reuse the live proxy instead of killing its sockets."""
    first = runtime.ensure_paper_protocol_adapter(adapters.spec, adapters.workspace)
    second = runtime.ensure_paper_protocol_adapter(adapters.spec, adapters.workspace)
    assert second is first
    assert adapters.created == 1 and adapters.removed == 0
    assert len(adapters.lock_keys) == 2
    assert adapters.lock_keys[0] == adapters.lock_keys[1]


def test_two_concurrent_viewers_share_one_adapter(adapters):
    """Serialize inspection and creation for the same workspace across workers."""
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _index: runtime.ensure_paper_protocol_adapter(adapters.spec, adapters.workspace), range(2)))
    assert results[0] is results[1]
    assert adapters.created == 1 and adapters.removed == 0


@pytest.mark.parametrize("field,value", [
    ("upstream_model", "new-model"), ("upstream_api_format", "anthropic"),
    ("upstream_base_url", "http://different-proxy"), ("upstream_api_key", "new-scoped-token"),
    ("user_id", uuid.UUID(int=42)),
])
def test_changed_identity_or_binding_replaces_the_old_adapter(adapters, field, value):
    """Reuse must never retain another owner or a stale model/protocol binding."""
    first = runtime.ensure_paper_protocol_adapter(adapters.spec, adapters.workspace)
    second = runtime.ensure_paper_protocol_adapter(replace(adapters.spec, **{field: value}), adapters.workspace)
    assert second is not first
    assert adapters.created == 2 and adapters.removed == 1


@pytest.mark.parametrize("changed", ["image", "network", "unhealthy"])
def test_incompatible_runtime_is_replaced(adapters, changed):
    """A stale image, namespace or unhealthy process cannot be reused."""
    first = runtime.ensure_paper_protocol_adapter(adapters.spec, adapters.workspace)
    if changed == "image":
        first.attrs["Image"] = "old-image"
    elif changed == "network":
        first.attrs["HostConfig"]["NetworkMode"] = "container:old-workspace"
    else:
        first.attrs["State"]["Health"]["Status"] = "unhealthy"
    second = runtime.ensure_paper_protocol_adapter(adapters.spec, adapters.workspace)
    assert second is not first
    assert adapters.removed == 1


def test_stopped_matching_adapter_is_restarted_without_replacement(adapters):
    """An idle adapter can return without changing its identity or binding."""
    first = runtime.ensure_paper_protocol_adapter(adapters.spec, adapters.workspace)
    first.attrs["State"]["Status"] = "exited"
    second = runtime.ensure_paper_protocol_adapter(adapters.spec, adapters.workspace)
    assert second is first
    assert adapters.started == 1 and adapters.removed == 0
