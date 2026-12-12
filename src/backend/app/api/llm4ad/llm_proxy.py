"""LLM 凭据代理（透明反向代理）端点。

演化任务容器内的 llm4ad / 用户评测脚本不再持有真实大模型凭据，只持有一次性
代理 token，并把请求发往本端点。本端点：

1. 从请求头取出代理 token（OpenAI 风格 ``Authorization: Bearer`` 或 Anthropic
   风格 ``x-api-key``）。
2. 经 :mod:`app.services.credential_broker` 校验 token 并解密还原真实凭据
   （type/base_url/api_key/auth_token）——一次 Redis 读取即可，无需查数据库。
3. 用真实凭据重写鉴权头，将原始请求（方法、路径、查询、请求体）透明转发到真实
   上游，并把响应（含 SSE 流）原样回传。

由于只换鉴权头、不解析请求体，天然兼容 openai / openai_compatible / anthropic
等协议。真实 key 始终不进入容器，从根本上消除评测脚本窃取 provider key 的路径。

鉴权方式即代理 token 本身（不可预测的随机串 + 短 TTL + 任务结束吊销）；本端点
不应暴露到公网，应仅在 Docker 用户网络内可达（部署侧加固）。
"""

from __future__ import annotations

import time
from collections.abc import Mapping

import httpx
from fastapi import APIRouter, Request, Response
from starlette.background import BackgroundTask
from starlette.responses import JSONResponse, StreamingResponse

from app.core.config import settings
from app.services import credential_broker
from app.services.native_retry import (
    NativeRetryWaitExceeded,
    native_retry_key,
    record_native_retry_cooldown,
    wait_native_retry_cooldown,
)
from app.services.research_llm_transport import (
    ResearchRequestCancelled,
    ResearchTransfer,
    iter_research_response,
    open_research_response,
)
from app.services.runtime_health import (
    classify_upstream_error,
    record_runtime_failure,
    runtime_request_cancelled,
)

router = APIRouter(prefix="/llmproxy", tags=["llm4ad.llmproxy"])

# 转发请求时需丢弃的请求头（逐跳头、由 httpx 重算的头、以及原鉴权头）。
_HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}
_DROP_REQUEST_HEADERS = _HOP_BY_HOP_HEADERS | {
    "host",
    "content-length",
    "connection",
    "authorization",
    "x-api-key",
}
# 回传响应时需丢弃的响应头（逐跳 / 由 Starlette 重算的头）。
_DROP_RESPONSE_HEADERS = _HOP_BY_HOP_HEADERS | {
    "content-length",
    "content-encoding",
    "transfer-encoding",
    "connection",
}


def _forward_headers(headers: Mapping[str, str], excluded: set[str]) -> dict[str, str]:
    """Retain end-to-end headers while discarding connection-nominated fields.

    Args:
        headers: Incoming HTTP headers before forwarding.
        excluded: Framing, credential or hop-by-hop names owned by this proxy.

    Returns:
        Headers independent of the incoming connection and its transfer framing.
    """
    nominated = {
        name.strip().lower()
        for key, value in headers.items()
        if key.lower() == "connection"
        for name in value.split(",")
    }
    return {
        key: value
        for key, value in headers.items()
        if key.lower() not in excluded and key.lower() not in nominated
    }


# 各 provider 类型在 base_url 缺省时的默认上游地址（兜底）。
_DEFAULT_BASE_URL = {
    "openai": "https://api.openai.com/v1",
    "openai_compatible": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com",
}


def _extract_proxy_token(request: Request) -> str | None:
    """从请求头取出代理 token，兼容 OpenAI / Anthropic 两种鉴权位置。"""
    auth = request.headers.get("authorization")
    if auth and auth.lower().startswith("bearer "):
        return auth[7:].strip()
    api_key = request.headers.get("x-api-key")
    if api_key:
        return api_key.strip()
    return None


def _build_auth_headers(provider_type: str, api_key: str, auth_token: str) -> dict[str, str]:
    """按 provider 类型构造发往真实上游的鉴权头。"""
    headers: dict[str, str] = {}
    if provider_type == "anthropic":
        # Anthropic 用 x-api-key；部分网关改用 Bearer auth_token。两种鉴权机制可能
        # 只配其一：仅有 auth_token 时也回填 x-api-key（官方 API 只认 x-api-key，
        # 而只认 Bearer 的网关会忽略多余的 x-api-key），避免单配 auth_token 时漏发
        # x-api-key 导致官方 API 401。
        key = api_key or auth_token
        if key:
            headers["x-api-key"] = key
        if auth_token:
            headers["authorization"] = f"Bearer {auth_token}"
    else:
        # openai / openai_compatible：Bearer api_key。
        key = api_key or auth_token
        if key:
            headers["authorization"] = f"Bearer {key}"
    return headers


def _join_upstream_url(base_url: str, path: str) -> str:
    """Join a provider base URL with a proxy path without duplicating ``/v1``.

    OpenAI clients normally receive a base URL ending in ``/v1``.  Protocol
    adapters such as cc-switch send the full ``/v1/chat/completions`` path, so
    a plain string join would otherwise produce ``/v1/v1/chat/completions``.
    """
    normalized_base = base_url.rstrip("/")
    normalized_path = path.lstrip("/")
    if normalized_base.lower().endswith("/v1") and normalized_path.lower().startswith("v1/"):
        normalized_path = normalized_path[3:]
    return f"{normalized_base}/{normalized_path}" if normalized_path else normalized_base


@router.api_route(
    "/{path:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    include_in_schema=False,
)
async def proxy_llm(path: str, request: Request) -> Response:
    """透明反向代理：校验代理 token 后用真实凭据转发到上游大模型。

    Args:
        path: 上游 API 子路径（如 ``chat/completions`` 或 ``v1/messages``）。
        request: 原始入站请求。

    Returns:
        透传上游响应的 ``StreamingResponse``，或鉴权失败时的错误响应。
    """
    token = _extract_proxy_token(request)
    creds = credential_broker.resolve_token(token) if token else None
    if creds is None:
        return JSONResponse(
            {"error": "invalid or expired proxy token"},
            status_code=401,
        )

    provider_type = creds.get("type", "openai_compatible")
    # 科研工作区会话的 token 会携带 workspace/session，用于上游失败时上报健康
    # 事件与对话内联通知；其他调用方没有这两个字段，走原样代理逻辑。
    runtime_workspace_id = creds.get("workspace_id")
    runtime_session_id = creds.get("session_id")
    base_url = (creds.get("base_url") or "").strip() or _DEFAULT_BASE_URL.get(provider_type, "")
    base_url = base_url.rstrip("/")
    if not base_url:
        return JSONResponse(
            {"error": "upstream base_url unavailable"},
            status_code=502,
        )

    upstream_url = _join_upstream_url(base_url, path)

    # 组装转发请求头：保留原头，剔除逐跳/鉴权头，再注入真实凭据。
    fwd_headers = _forward_headers(request.headers, _DROP_REQUEST_HEADERS)
    fwd_headers.update(
        _build_auth_headers(provider_type, creds.get("api_key", ""), creds.get("auth_token", ""))
    )

    body = await request.body()

    runtime = bool(runtime_workspace_id and runtime_session_id)
    native_retry = runtime and creds.get("retry_owner") == "client"
    transfer = ResearchTransfer(len(body), native=native_retry) if runtime else None
    cooldown_key = native_retry_key(creds) if native_retry else None
    # Claude Code owns response deadlines; stalled writes must still release the socket.
    timeout = (
        httpx.Timeout(
            connect=10.0,
            read=None,
            write=settings.PAPER_MODEL_WRITE_TIMEOUT_SECONDS,
            pool=10.0,
        )
        if runtime
        else httpx.Timeout(creds.get("timeout") or 60.0, connect=30.0)
    )
    client = httpx.AsyncClient(timeout=timeout)
    request_started_at = time.time()

    async def cancelled() -> bool:
        """Stop old requests even when a protocol adapter keeps its socket open."""
        return await request.is_disconnected() or await runtime_request_cancelled(
            runtime_workspace_id,
            runtime_session_id,
            request_started_at,
        )

    def build_request() -> httpx.Request:
        """Build a fresh request without changing its body or provider credentials."""
        return client.build_request(
            request.method,
            upstream_url,
            headers=fwd_headers,
            # multi_items() 保留重复 query key（如 Azure 的 api-version 等）。
            params=list(request.query_params.multi_items()),
            content=body,
        )

    try:
        if cooldown_key is not None:
            await wait_native_retry_cooldown(cooldown_key, cancelled)
        if runtime:
            upstream_resp, iterator, first_chunk = await open_research_response(
                client,
                build_request,
                workspace_id=runtime_workspace_id,
                session_id=runtime_session_id,
                cancelled=cancelled,
                request_started_at=request_started_at,
                retry=not native_retry,
                transfer=transfer,
            )
            if (
                cooldown_key is not None
                and upstream_resp.status_code == 504
                and upstream_resp.headers.get("x-should-retry", "").strip().lower() != "false"
            ):
                try:
                    upstream_resp.headers["retry-after"] = await record_native_retry_cooldown(
                        cooldown_key, upstream_resp.headers.get("retry-after"), cancelled
                    )
                except BaseException:
                    await upstream_resp.aclose()
                    raise
        else:
            upstream_resp = await client.send(build_request(), stream=True)
            iterator, first_chunk = upstream_resp.aiter_bytes(), None
    except ResearchRequestCancelled:
        await client.aclose()
        return Response(status_code=499, headers={"x-should-retry": "false"})
    except NativeRetryWaitExceeded as exc:
        if transfer:
            transfer.record("cooldown", None, exc)
        await client.aclose()
        return JSONResponse(
            {"error": str(exc)},
            status_code=504,
            headers={"x-should-retry": "false", "retry-after": exc.retry_after},
        )
    except httpx.HTTPError as exc:
        await client.aclose()
        retry_headers = {}
        if cooldown_key is not None and isinstance(exc, httpx.TimeoutException):
            try:
                retry_headers["retry-after"] = await record_native_retry_cooldown(
                    cooldown_key, None, cancelled
                )
            except ResearchRequestCancelled:
                return Response(status_code=499, headers={"x-should-retry": "false"})
        reason = type(exc).__name__ if runtime else str(exc) or type(exc).__name__
        return JSONResponse(
            {
                "error": f"upstream request failed: {reason}",
                **({"request_id": transfer.request_id} if transfer else {}),
            },
            status_code=504 if runtime and isinstance(exc, httpx.TimeoutException) else 502,
            headers=(
                {"x-should-retry": "false"}
                if runtime
                and not (
                    native_retry
                    and isinstance(
                        exc, (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError)
                    )
                )
                else retry_headers
            ),
        )
    except BaseException:
        await client.aclose()
        raise

    resp_headers = _forward_headers(upstream_resp.headers, _DROP_RESPONSE_HEADERS)

    async def _stream():
        try:
            if runtime and await cancelled():
                return
            if first_chunk is not None:
                yield first_chunk
            output = iter_research_response(iterator, cancelled) if runtime else iterator
            async for chunk in output:
                yield chunk
        except ResearchRequestCancelled:
            return
        except Exception as exc:  # noqa: BLE001
            # 上游在流式响应中途断连/超时：记录失败（不投递通知），并让异常
            # 正常终止本流——客户端会看到截断并重试。
            if transfer:
                transfer.record("stream", upstream_resp.status_code, exc)
            if runtime_workspace_id and runtime_session_id:
                record_runtime_failure(
                    runtime_workspace_id,
                    runtime_session_id,
                    reason=classify_upstream_error(exc, None),
                    status_code=None,
                    message=type(exc).__name__,
                    notify=False,
                    request_started_at=request_started_at,
                )
            raise
        finally:
            await upstream_resp.aclose()
            await client.aclose()

    return StreamingResponse(
        _stream(),
        status_code=upstream_resp.status_code,
        headers=resp_headers,
        media_type=resp_headers.get("content-type"),
        background=BackgroundTask(client.aclose),
    )
