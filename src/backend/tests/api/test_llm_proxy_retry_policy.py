"""Research retry ownership and buffered HTTP framing regressions."""

import asyncio
import json
import math
import time
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from redis.exceptions import ConnectionError as RedisConnectionError
from starlette.requests import Request

from app.api.llm4ad import llm_proxy
from app.core import redis as redis_core
from app.services import native_retry, research_llm_transport


@pytest.fixture
def proxy(monkeypatch):
    """Provide a synthetic upstream without any provider or Redis access."""
    credentials = {
        "type": "openai",
        "base_url": "https://provider.invalid/v1",
        "api_key": "synthetic-provider-key",
        "workspace_id": "workspace",
        "session_id": "session",
    }
    monkeypatch.setattr(llm_proxy.credential_broker, "resolve_token", lambda _token: credentials)
    monkeypatch.setattr(llm_proxy, "runtime_request_cancelled", AsyncMock(return_value=False))
    failure = Mock()
    monkeypatch.setattr(research_llm_transport, "record_runtime_failure", failure)
    monkeypatch.setattr(research_llm_transport, "record_runtime_recovery", Mock())
    monkeypatch.setattr(research_llm_transport.settings, "PAPER_MODEL_RETRY_DELAY_SECONDS", 0)
    monkeypatch.setattr(research_llm_transport.settings, "PAPER_MODEL_MAX_RETRIES", 2)
    monkeypatch.setattr(research_llm_transport.settings, "PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS", 0)
    monkeypatch.setattr(native_retry, "_local_deadlines", {})
    monkeypatch.setattr(redis_core, "get_async_redis", AsyncMock(return_value=CooldownRedis()))
    factory = httpx.AsyncClient
    clients = []

    def install(handler):
        def create(**kwargs):
            client = factory(transport=httpx.MockTransport(handler), **kwargs)
            clients.append(client)
            return client

        monkeypatch.setattr(llm_proxy.httpx, "AsyncClient", create)

    def request(headers=(), body=b'{"stream":true}'):
        async def receive():
            return {"type": "http.request", "body": body, "more_body": False}

        return Request(
            {
                "type": "http",
                "method": "POST",
                "path": "/",
                "query_string": b"tag=first&tag=second",
                "headers": [(b"authorization", b"Bearer opaque"), *headers],
            },
            receive,
        )

    return credentials, install, request, clients, failure


@pytest.mark.parametrize(
    "failure_name",
    ["WriteTimeout", "ReadTimeout", "PoolTimeout", "ConnectError", "RemoteProtocolError"],
)
def test_native_retry_owner_does_not_multiply_attempts_or_disable_sdk_recovery(proxy, failure_name):
    """Return a transient result for one SDK attempt without forbidding its next attempt."""
    credentials, install, request, clients, failure = proxy
    credentials["retry_owner"] = "client"
    attempts = []

    async def handler(upstream):
        attempts.append(upstream)
        raise getattr(httpx, failure_name)("Synthetic transport interruption")

    install(handler)
    response = asyncio.run(llm_proxy.proxy_llm("chat/completions", request()))
    assert response.status_code == (504 if failure_name.endswith("Timeout") else 502)
    assert response.headers.get("x-should-retry") != "false"
    assert len(attempts) == 1
    assert len(failure.call_args_list) == 1
    assert failure.call_args.kwargs["retrying"] is False
    assert all(client.is_closed for client in clients)


class CooldownRedis:
    """Share synthetic Redis deadlines between separate incoming requests."""

    def __init__(self):
        self.deadlines = {}

    async def eval(self, _script, _key_count, key, *arguments):
        now = time.monotonic()
        if arguments:
            self.deadlines[key] = max(self.deadlines.get(key, 0), now + int(arguments[0]) / 1000)
        return math.ceil(max(0, self.deadlines.get(key, 0) - now) * 1000)


@pytest.fixture
def native_cooldown(proxy, monkeypatch):
    """Use short real waits and an isolated shared cooldown backend."""
    credentials, _, _, _, _ = proxy
    credentials.update(retry_owner="client", model="model-a")
    monkeypatch.setitem(llm_proxy.settings.__dict__, "PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS", 0.06)
    monkeypatch.setattr(llm_proxy.settings, "PAPER_MODEL_MAX_RETRY_WAIT_SECONDS", 1)
    monkeypatch.setattr(research_llm_transport, "_CANCEL_POLL_INTERVAL_SECONDS", 0.001)
    backend = CooldownRedis()
    monkeypatch.setattr(redis_core, "get_async_redis", AsyncMock(return_value=backend))
    return backend


async def consume(response):
    """Drain a proxy response and release every upstream resource."""
    if hasattr(response, "body_iterator"):
        async for _chunk in response.body_iterator:
            pass
    if response.background is not None:
        await response.background()


def test_native_retry_defaults_allow_four_extra_attempts_and_five_second_spacing():
    """Keep the approved native recovery allowance configurable."""
    fields = type(llm_proxy.settings).model_fields
    assert fields["PAPER_MODEL_MAX_RETRIES"].default == 4
    assert fields["PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS"].default == 5


@pytest.mark.parametrize("upstream_delay", [None, "0.11"])
def test_native_504_next_request_waits_even_when_adapter_drops_headers(proxy, native_cooldown, upstream_delay):
    """Pace a new client request without any forwarded Retry-After header."""
    _, install, request, clients, _ = proxy
    attempts = []

    async def handler(upstream):
        attempts.append((time.monotonic(), upstream.content))
        return httpx.Response(
            504 if len(attempts) == 1 else 200,
            headers={"retry-after": upstream_delay} if upstream_delay else {},
            content=b"synthetic response",
        )

    install(handler)

    async def exercise():
        first = await llm_proxy.proxy_llm("chat/completions", request())
        assert first.status_code == 504
        assert int(first.headers.get("retry-after", "0")) >= 1
        await consume(first)
        assert len(attempts) == 1
        second = await llm_proxy.proxy_llm("chat/completions", request())
        assert second.status_code == 200
        await consume(second)

    asyncio.run(exercise())
    assert len(attempts) == 2
    assert attempts[1][0] - attempts[0][0] >= (float(upstream_delay) if upstream_delay else 0.06) - 0.005
    assert attempts[0][1] == attempts[1][1]
    assert native_cooldown.deadlines
    assert all(client.is_closed for client in clients)


def test_native_local_504_records_the_same_cooldown(proxy, native_cooldown):
    """A gateway upload timeout cannot produce an immediate native retry."""
    _, install, request, clients, _ = proxy
    attempts = []

    async def handler(_upstream):
        attempts.append(time.monotonic())
        if len(attempts) == 1:
            raise httpx.WriteTimeout("Synthetic stalled upload")
        return httpx.Response(200, content=b"recovered")

    install(handler)

    async def exercise():
        first = await llm_proxy.proxy_llm("chat/completions", request())
        assert first.status_code == 504
        assert int(first.headers.get("retry-after", "0")) >= 1
        assert first.headers.get("x-should-retry") != "false"
        await consume(first)
        second = await llm_proxy.proxy_llm("chat/completions", request())
        await consume(second)

    asyncio.run(exercise())
    assert len(attempts) == 2
    assert attempts[1] - attempts[0] >= 0.055
    assert native_cooldown.deadlines
    assert all(client.is_closed for client in clients)


def test_native_cooldown_over_budget_never_forwards_another_request(proxy, native_cooldown, monkeypatch):
    """Reject excessive remaining cooldowns without launching another attempt."""
    _, install, request, clients, failure = proxy
    monkeypatch.setattr(llm_proxy.settings, "PAPER_MODEL_MAX_RETRY_WAIT_SECONDS", 0.02)
    attempts = []

    async def handler(upstream):
        attempts.append(upstream)
        return httpx.Response(504, headers={"retry-after": "120"}, content=b"long cooldown")

    install(handler)

    async def exercise():
        first = await llm_proxy.proxy_llm("chat/completions", request())
        await consume(first)
        second = await asyncio.wait_for(llm_proxy.proxy_llm("chat/completions", request()), 0.2)
        assert second.status_code == 504
        assert second.headers["x-should-retry"] == "false"
        assert int(second.headers["retry-after"]) >= 119
        await consume(second)

    asyncio.run(exercise())
    assert len(attempts) == 1
    assert failure.call_count == 1
    assert native_cooldown.deadlines
    assert all(client.is_closed for client in clients)


@pytest.mark.parametrize("stop_source", ["stop", "disconnect"])
def test_native_cooldown_stop_or_disconnect_never_starts_an_attempt(proxy, native_cooldown, monkeypatch, stop_source):
    """Release a waiting native request promptly without a provider failure."""
    _, install, request, clients, failure = proxy
    attempts = []

    async def handler(upstream):
        attempts.append(upstream)
        return httpx.Response(504, content=b"synthetic timeout")

    install(handler)

    async def exercise():
        await consume(await llm_proxy.proxy_llm("chat/completions", request()))
        stopped = False

        async def cancelled(*_args):
            return stopped

        incoming = request()
        if stop_source == "stop":
            monkeypatch.setattr(llm_proxy, "runtime_request_cancelled", cancelled)
        else:
            monkeypatch.setattr(incoming, "is_disconnected", cancelled)
        pending = asyncio.create_task(llm_proxy.proxy_llm("chat/completions", incoming))
        await asyncio.sleep(0.005)
        stopped = True
        response = await asyncio.wait_for(pending, 0.1)
        assert response.status_code == 499
        assert response.headers["x-should-retry"] == "false"

    asyncio.run(exercise())
    assert len(attempts) == 1
    assert failure.call_count == 1
    assert native_cooldown.deadlines
    assert all(client.is_closed for client in clients)


@pytest.mark.parametrize("field", ["model", "session_id", "workspace_id", "api_key", "base_url"])
def test_native_cooldown_is_private_and_isolated_by_binding(proxy, native_cooldown, field):
    """Changing a provider binding cannot inherit another model's cooldown."""
    credentials, install, request, _, _ = proxy
    attempts = []

    async def handler(upstream):
        attempts.append(upstream)
        return httpx.Response(504 if len(attempts) == 1 else 200, content=b"synthetic response")

    install(handler)

    async def exercise():
        await consume(await llm_proxy.proxy_llm("chat/completions", request()))
        credentials[field] = "https://other.invalid/v1" if field == "base_url" else "other-binding"
        started = time.monotonic()
        await consume(await llm_proxy.proxy_llm("chat/completions", request()))
        assert time.monotonic() - started < 0.05

    asyncio.run(exercise())
    assert len(attempts) == 2
    assert native_cooldown.deadlines
    assert all("synthetic-provider-key" not in key and "workspace" not in key for key in native_cooldown.deadlines)


def test_native_504_default_minimum_is_five_real_seconds(proxy, native_cooldown, monkeypatch):
    """Verify the production minimum despite an adapter losing all error headers."""
    _, install, request, _, _ = proxy
    monkeypatch.setattr(llm_proxy.settings, "PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS", 5)
    monkeypatch.setattr(llm_proxy.settings, "PAPER_MODEL_MAX_RETRY_WAIT_SECONDS", 6)
    attempts = []

    async def handler(_upstream):
        attempts.append(time.monotonic())
        return httpx.Response(504 if len(attempts) == 1 else 200, content=b"synthetic response")

    install(handler)

    async def exercise():
        first = await llm_proxy.proxy_llm("chat/completions", request())
        assert first.headers["retry-after"] == "5"
        await consume(first)
        await consume(await asyncio.wait_for(llm_proxy.proxy_llm("chat/completions", request()), 7))

    asyncio.run(exercise())
    assert len(attempts) == 2
    assert attempts[1] - attempts[0] >= 5
    assert native_cooldown.deadlines


@pytest.mark.parametrize("failure_mode", ["both", "record", "read"])
def test_native_cooldown_redis_outage_preserves_available_paced_forwarding(
    proxy, native_cooldown, monkeypatch, failure_mode
):
    """Redis failures retain known cooldowns without making another upstream attempt."""
    _, install, request, clients, _ = proxy
    evaluate = native_cooldown.eval

    async def unavailable(script, count, key, *arguments):
        if failure_mode == "both" or (bool(arguments) == (failure_mode == "record")):
            raise RedisConnectionError("Synthetic unavailable Redis")
        return await evaluate(script, count, key, *arguments)

    monkeypatch.setattr(native_cooldown, "eval", unavailable)
    attempts = []

    async def handler(_upstream):
        attempts.append(time.monotonic())
        return httpx.Response(
            504 if len(attempts) == 1 else 200,
            headers={"retry-after": "0.11"},
            content=b"synthetic response",
        )

    install(handler)

    async def exercise():
        await consume(await llm_proxy.proxy_llm("chat/completions", request()))
        await consume(await llm_proxy.proxy_llm("chat/completions", request()))

    asyncio.run(exercise())
    assert len(attempts) == 2
    assert attempts[1] - attempts[0] >= 0.105
    assert all(client.is_closed for client in clients)


def test_native_shared_cooldown_survives_worker_local_state_loss(proxy, native_cooldown):
    """A different proxy worker still observes the shared longer provider delay."""
    _, install, request, _, _ = proxy
    attempts = []

    async def handler(_upstream):
        attempts.append(time.monotonic())
        return httpx.Response(
            504 if len(attempts) == 1 else 200,
            headers={"retry-after": "0.11"},
            content=b"synthetic response",
        )

    install(handler)

    async def exercise():
        await consume(await llm_proxy.proxy_llm("chat/completions", request()))
        native_retry._local_deadlines.clear()
        await consume(await llm_proxy.proxy_llm("chat/completions", request()))

    asyncio.run(exercise())
    assert len(attempts) == 2
    assert attempts[1] - attempts[0] >= 0.105
    assert native_cooldown.deadlines


def test_native_provider_no_retry_policy_does_not_create_a_cooldown(proxy, native_cooldown):
    """Preserve explicit provider policy without manufacturing a native retry."""
    _, install, request, _, _ = proxy
    attempts = []

    async def handler(upstream):
        attempts.append(upstream)
        return httpx.Response(504, headers={"x-should-retry": "false"}, content=b"terminal")

    install(handler)

    async def exercise():
        response = await llm_proxy.proxy_llm("chat/completions", request())
        assert response.headers["x-should-retry"] == "false"
        await consume(response)

    asyncio.run(exercise())
    assert len(attempts) == 1
    assert not native_cooldown.deadlines


def test_native_partial_output_failure_never_creates_a_retry_or_cooldown(proxy, native_cooldown):
    """A late stream timeout must preserve output without replaying its request."""
    _, install, request, clients, _ = proxy
    attempts = []

    class PartialBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"partial tool arguments"
            raise httpx.ReadTimeout("Synthetic interrupted output")

    async def handler(upstream):
        attempts.append(upstream)
        return httpx.Response(200, stream=PartialBody())

    install(handler)

    async def exercise():
        response = await llm_proxy.proxy_llm("chat/completions", request())
        stream = response.body_iterator
        assert await anext(stream) == b"partial tool arguments"
        with pytest.raises(httpx.ReadTimeout):
            await anext(stream)

    asyncio.run(exercise())
    assert len(attempts) == 1
    assert not native_cooldown.deadlines
    assert all(client.is_closed for client in clients)


def test_legacy_token_retains_gateway_retry_budget_despite_caller_headers(proxy):
    """Only server-issued credential metadata can transfer retry ownership."""
    _, install, request, _, _ = proxy
    attempts = []

    async def handler(upstream):
        attempts.append(upstream)
        if len(attempts) < 3:
            raise httpx.WriteTimeout("Synthetic stalled upload")
        return httpx.Response(200, content=b"data: recovered\n\n")

    install(handler)

    async def exercise():
        response = await llm_proxy.proxy_llm(
            "chat/completions", request(headers=[(b"x-llm4ad-retry-owner", b"client")])
        )
        assert response.status_code == 200
        assert b"".join([chunk async for chunk in response.body_iterator]) == b"data: recovered\n\n"
        await response.background()

    asyncio.run(exercise())
    assert len(attempts) == 3


def test_native_owner_preserves_provider_cooldown_without_gateway_retry(proxy):
    """The native client receives the provider's cooldown and explicit policy intact."""
    credentials, install, request, _, _ = proxy
    credentials["retry_owner"] = "client"
    attempts = []

    async def handler(upstream):
        attempts.append(upstream)
        return httpx.Response(
            429,
            headers={"retry-after": "120", "x-should-retry": "false"},
            content=b"synthetic quota",
        )

    install(handler)

    async def exercise():
        response = await llm_proxy.proxy_llm("chat/completions", request())
        assert response.status_code == 429
        assert response.headers["retry-after"] == "120"
        assert response.headers["x-should-retry"] == "false"
        assert b"".join([chunk async for chunk in response.body_iterator]) == b"synthetic quota"
        await response.background()

    asyncio.run(exercise())
    assert len(attempts) == 1


def test_native_cancellation_still_forbids_retries(proxy, monkeypatch):
    """Stop is terminal even when the native client owns transient recovery."""
    credentials, install, request, clients, failure = proxy
    credentials["retry_owner"] = "client"
    monkeypatch.setattr(llm_proxy, "runtime_request_cancelled", AsyncMock(return_value=True))

    async def handler(_upstream):
        await asyncio.Event().wait()

    install(handler)
    response = asyncio.run(llm_proxy.proxy_llm("chat/completions", request()))
    assert response.status_code == 499
    assert response.headers["x-should-retry"] == "false"
    assert all(client.is_closed for client in clients)
    failure.assert_not_called()


def test_buffered_request_rebuilds_framing_and_strips_connection_nominated_headers(proxy):
    """Hop-by-hop transfer framing cannot cross a buffered credential proxy."""
    _, install, request, _, _ = proxy
    body = b'{"messages":[]}'

    async def handler(upstream):
        assert upstream.content == body
        assert upstream.headers["content-length"] == str(len(body))
        assert "transfer-encoding" not in upstream.headers
        assert "x-private-hop" not in upstream.headers
        assert "proxy-authorization" not in upstream.headers
        assert "te" not in upstream.headers
        assert upstream.headers["x-end-to-end"] == "retained"
        assert upstream.headers["authorization"] == "Bearer synthetic-provider-key"
        assert upstream.url.params.get_list("tag") == ["first", "second"]
        return httpx.Response(
            200,
            headers={
                "connection": "x-response-hop",
                "x-response-hop": "private",
                "x-request-id": "kept",
            },
            content=b"data: ok\n\n",
        )

    install(handler)

    async def exercise():
        response = await llm_proxy.proxy_llm(
            "chat/completions",
            request(
                headers=[
                    (b"transfer-encoding", b"chunked"),
                    (b"content-length", b"999999"),
                    (b"connection", b"keep-alive, x-private-hop"),
                    (b"x-private-hop", b"private"),
                    (b"proxy-authorization", b"synthetic-proxy-key"),
                    (b"te", b"trailers"),
                    (b"x-end-to-end", b"retained"),
                ],
                body=body,
            ),
        )
        assert response.status_code == 200
        assert "connection" not in response.headers
        assert "x-response-hop" not in response.headers
        assert response.headers["x-request-id"] == "kept"
        assert b"".join([chunk async for chunk in response.body_iterator]) == b"data: ok\n\n"
        await response.background()

    asyncio.run(exercise())


@pytest.mark.parametrize(
    ("mode", "stage", "status"),
    [
        ("WriteTimeout", "upload", None),
        ("PoolTimeout", "pool", None),
        ("ConnectTimeout", "connect", None),
        ("ReadTimeout", "headers", None),
        ("empty", "first_byte", 200),
        ("upstream", "upstream", 504),
        ("stream", "stream", 200),
    ],
)
def test_model_diagnostics_distinguish_failure_location(proxy, caplog, mode, stage, status):
    """Log actual transfer phases without private payloads or invented HTTP statuses."""
    credentials, install, request, _, _ = proxy
    credentials["retry_owner"] = "client"

    class BrokenStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            if mode == "stream":
                yield b"chunk"
            raise httpx.ReadTimeout("diagnostic-secret")

    async def handler(_upstream):
        if mode in ("stream", "empty"):
            return httpx.Response(200, stream=BrokenStream())
        if mode == "upstream":
            return httpx.Response(504, content=b"private-provider-message")
        raise getattr(httpx, mode)("diagnostic-secret")

    async def exercise():
        response = await llm_proxy.proxy_llm("private-path", request(body=b"private-body"))
        if mode == "stream":
            with pytest.raises(httpx.ReadTimeout):
                await consume(response)
        elif mode == "upstream":
            await consume(response)
        else:
            assert response.status_code == 504

    install(handler)
    asyncio.run(exercise())
    records = [
        r.getMessage() for r in caplog.records if r.getMessage().startswith("research_transfer ")
    ]
    assert len(records) == 1
    row = json.loads(records[0].split(" ", 1)[1])
    assert row["stage"] == stage and row["upstream_status"] == status
    assert row["body_bytes"] == 12 and row["elapsed_ms"] >= 0
    assert row["owner"] == "client" and row["attempt"] == 1
    assert row["request_id"] and row["wait_ms"] >= 0
    assert all(
        x not in records[0]
        for x in ("secret", "provider.invalid", "private-", "synthetic-", "opaque")
    )


def test_legacy_attempts_share_only_the_anonymous_request_id(proxy, caplog):
    """Identify internal retries without putting attribution on the provider wire."""
    _, install, request, _, _ = proxy

    async def handler(upstream):
        assert "x-llm4ad-request-id" not in upstream.headers
        return httpx.Response(504, content=b"failure")

    async def exercise():
        await consume(await llm_proxy.proxy_llm("chat/completions", request()))

    install(handler)
    asyncio.run(exercise())
    rows = [
        json.loads(r.getMessage().split(" ", 1)[1])
        for r in caplog.records
        if r.getMessage().startswith("research_transfer ")
    ]
    assert [row["attempt"] for row in rows] == [1, 2, 3]
    assert len({row["request_id"] for row in rows}) == 1
    assert all(row["owner"] == "proxy" for row in rows)


def test_transfer_trace_records_only_phase_durations_and_safe_case_id(proxy, caplog):
    """Record upload timings while omitting trace extension data."""
    credentials, install, request, _, failure = proxy
    credentials["retry_owner"] = "client"

    async def handler(upstream):
        trace = upstream.extensions["trace"]
        for event in ["connection.connect_tcp.started", "http11.send_request_body.started"]:
            await trace(event, {"host": "hidden-secret"})
            await asyncio.sleep(0.005)
        raise httpx.WriteTimeout("hidden-secret")

    install(handler)
    response = asyncio.run(llm_proxy.proxy_llm("messages", request()))
    row = json.loads(
        next(
            r.getMessage().split(" ", 1)[1]
            for r in caplog.records
            if r.getMessage().startswith("research_transfer ")
        )
    )
    assert row["phase_ms"]["connect"] >= 4
    assert row["phase_ms"]["upload"] >= 4
    assert json.loads(response.body)["request_id"] == row["request_id"]
    assert failure.call_args.kwargs["message"] == "WriteTimeout"
    assert "hidden-secret" not in str(row)
    assert b"hidden-secret" not in response.body
