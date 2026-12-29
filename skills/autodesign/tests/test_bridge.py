"""Exercise the real AutoDesign MCP surface and its HTTP forwarding contract."""

import ast
import asyncio
import csv
import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

BRIDGE_PATH = Path(__file__).resolve().parents[3] / "docker/paper-agent/autodesign_bridge.py"
WORKSPACE_ID = "e650e4fc-30a1-4d3d-9a10-a737aaf52550"
TASK_ID = "7879716f-63c8-476b-8bbc-0b567be4d05a"
RUNTIME_URL = "http://runtime.internal/api/v1/llm4ad/autodesign/runtime/operations"
TOKEN = "test-runtime-token-never-return"


@pytest.fixture
def bridge(monkeypatch):
    """Load the standalone server and supply workspace-owned runtime settings."""
    spec = importlib.util.spec_from_file_location("autodesign_bridge", BRIDGE_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setenv("LLM4AD_AUTODESIGN_URL", RUNTIME_URL)
    monkeypatch.setenv("LLM4AD_AUTODESIGN_WORKSPACE_ID", WORKSPACE_ID)
    monkeypatch.setenv("LLM4AD_AUTODESIGN_TOKEN", TOKEN)
    monkeypatch.delenv("LLM4AD_AUTODESIGN_TIMEOUT_SECONDS", raising=False)
    monkeypatch.delenv("TASK_DEP_INSTALL_TIMEOUT", raising=False)
    return module


@pytest.fixture
def transport(bridge, monkeypatch):
    """Capture actual HTTP requests while keeping tests off the network."""
    original_client = httpx.AsyncClient
    requests, options = [], []

    def install(handler):
        def respond(request):
            requests.append(request)
            return handler(request)

        def client(**kwargs):
            options.append(kwargs)
            return original_client(transport=httpx.MockTransport(respond), **kwargs)

        monkeypatch.setattr(bridge.httpx, "AsyncClient", client)
        return requests, options

    return install


@pytest.mark.parametrize(
    ("tool", "kwargs", "operation", "task_id", "arguments"),
    [
        ("get_task_context", {}, "context", None, {}),
        ("get_experiment_summary", {"task_id": TASK_ID}, "get_experiment_summary", TASK_ID, {}),
        ("query_experiment", {"section": "history"}, "query_experiment", None,
         {"section": "history", "offset": 0, "limit": 20}),
        ("compare_experiments", {"comparison_task_id": TASK_ID}, "compare_experiments", None,
         {"comparison_task_id": TASK_ID}),
        ("run_analysis_script", {"script": "print(1)"}, "run_analysis_script", None,
         {"script": "print(1)", "timeout_seconds": 60, "refresh": False}),
        ("get_analysis_output", {"script_id": "a"*32}, "get_analysis_output", None,
         {"script_id": "a"*32, "offset": 0, "include_script": False}),
        (
            "publish_design_artifact",
            {"kind": "design_brief", "content": {"objective": "Minimize cost"}, "base_revision": "current", "task_id": TASK_ID},
            "record_artifact",
            TASK_ID,
            {"kind": "design_brief", "content": {"objective": "Minimize cost"}, "base_revision": "current"},
        ),
        ("get_memory_context", {}, "memory_context", None, {}),
        ("get_memory_context", {"task_id": TASK_ID}, "memory_context", TASK_ID, {}),
        ("list_memory_cards", {}, "memory_list", None, {"scope": "user", "page": 1, "page_size": 20}),
        ("list_memory_cards", {"scope": "task", "task_id": TASK_ID, "page": 2, "page_size": 10}, "memory_list", TASK_ID, {"scope": "task", "page": 2, "page_size": 10}),
        ("save_memory_card", {"content": "Verified observation", "scope": "task", "task_id": TASK_ID, "memory_id": "existing", "metadata": {"source_path": "logs/run.log"}}, "memory_save", TASK_ID, {"scope": "task", "card": {"id": "existing", "type": "general_insight", "title": "", "content": "Verified observation", "tags": [], "metadata": {"llm4ad_evidence": {"source_path": "logs/run.log"}}}}),
        ("update_project_name", {"name": "Scheduling optimization"}, "rename", None, {"name": "Scheduling optimization"}),
        ("get_task_context", {"task_id": TASK_ID}, "context", TASK_ID, {}),
        ("list_task_files", {}, "list_files", None, {"area": "run", "directory": ""}),
        (
            "list_task_files",
            {"area": "input", "task_id": TASK_ID, "directory": "algorithm"},
            "list_files",
            TASK_ID,
            {"area": "input", "directory": "algorithm"},
        ),
        ("read_task_file", {"path": ".final_state.json"}, "read_file", None, {"path": ".final_state.json", "area": "run"}),
        (
            "read_task_file",
            {"path": "evaluator.py", "area": "input", "task_id": TASK_ID, "start_line": 2, "end_line": 8},
            "read_file",
            TASK_ID,
            {"path": "evaluator.py", "area": "input", "start_line": 2, "end_line": 8},
        ),
        (
            "read_task_file",
            {"path": "config.yaml", "area": "draft", "end_line": 12},
            "read_file",
            None,
            {"path": "config.yaml", "area": "draft", "end_line": 12},
        ),
        ("create_child_task", {"parent_task_id": TASK_ID}, "create_child", TASK_ID, {"config_patch": None, "seed": "input", "name": None}),
        (
            "create_child_task",
            {"parent_task_id": TASK_ID, "seed": "best", "name": "adjusted", "config_patch": {"coder": {"type": "custom"}}},
            "create_child",
            TASK_ID,
            {"config_patch": {"coder": {"type": "custom"}}, "seed": "best", "name": "adjusted"},
        ),
        (
            "patch_child_parameters",
            {
                "task_id": TASK_ID,
                "config_patch": {
                    "evaluator": {"dataset": {"mode": "files", "files": ["data/a.json"]}},
                    "planner": {"build": {"script": "make"}},
                },
            },
            "patch_child",
            TASK_ID,
            {
                "config_patch": {
                    "evaluator": {"dataset": {"mode": "files", "files": ["data/a.json"]}},
                    "planner": {"build": {"script": "make"}},
                }
            },
        ),
        (
            "validate_project",
            {"project_path": "/workspace/source/draft/task"},
            "validate",
            None,
            {"project_path": "/workspace/source/draft/task", "timeout_seconds": 120},
        ),
        ("prepare_task", {}, "publish", None, {"project_id": None, "name": None, "enable_memory": None}),
        (
            "prepare_task",
            {"project_id": WORKSPACE_ID, "task_id": TASK_ID, "name": "child", "enable_memory": False},
            "publish",
            TASK_ID,
            {"project_id": WORKSPACE_ID, "name": "child", "enable_memory": False},
        ),
        ("start_task", {"task_id": TASK_ID}, "start", TASK_ID, {}),
        ("patch_task_parameters", {"task_id": TASK_ID, "config_patch": {"random_seed": 3}}, "patch_child", TASK_ID, {"config_patch": {"random_seed": 3}}),
        ("sync_task_draft", {"task_id": TASK_ID, "resolution": "keep_draft"}, "sync_draft", TASK_ID, {"resolution": "keep_draft"}),
        ("stop_task", {"task_id": TASK_ID}, "stop", TASK_ID, {}),
    ],
)
def test_scoped_operation_envelopes(bridge, transport, tool, kwargs, operation, task_id, arguments):
    """Forward exact scope, nested configuration and explicit optional values."""
    result = {"task_id": task_id, "project_path": "/workspace/source/draft/task", "revision": "verified-revision"}
    requests, options = transport(lambda request: httpx.Response(200, json=result))
    assert asyncio.run(getattr(bridge, tool)(**kwargs)) == result
    assert len(requests) == 1
    assert requests[0].method == "POST"
    assert str(requests[0].url) == RUNTIME_URL
    assert requests[0].headers["x-llm4ad-runtime-token"] == TOKEN
    assert json.loads(requests[0].content) == {
        "workspace_id": WORKSPACE_ID,
        "operation": operation,
        "task_id": task_id,
        "arguments": arguments,
    }
    assert options[0]["trust_env"] is False


def test_full_read_is_not_truncated(bridge, transport):
    """Return long file content intact when no range was requested."""
    response = {"content": "candidate source\n" * 10000, "total_lines": 10000, "start_line": 1, "end_line": 10000}
    transport(lambda request: httpx.Response(200, json=response))
    assert asyncio.run(bridge.read_task_file("generated/candidate.json")) == response


def test_checkpoint_reads_route_bulk_data_to_analysis(bridge, transport):
    """Avoid large or repeatedly paged JSON responses while preserving short citations."""
    path = "run/checkpoints/iga_checkpoint_gen_8_deadbeef.json"
    response = {"content": "a" * 22000, "revision": "abc", "total_lines": 5000}
    transport(lambda _: httpx.Response(200, json=response))
    large = asyncio.run(bridge.read_task_file(path))
    assert large["content_omitted"] and "content" not in large and large["revision"] == "abc"
    response["content"] = "b" * 10000
    assert asyncio.run(bridge.read_task_file(path, start_line=1, end_line=250)) == response
    repeated = asyncio.run(bridge.read_task_file(path, start_line=251, end_line=500))
    assert repeated["content_omitted"] and "run_analysis_script" in repeated["analysis_hint"]
    response["content"] = "short"
    assert asyncio.run(bridge.read_task_file(path, start_line=8, end_line=8))["content"] == "short"


def test_analysis_context_deduplicates_config_and_recommends_computation(bridge, transport):
    """Keep one config and suggest scripts without losing requested evidence."""
    context = {"task": {"input_args": {"x": 1}}, "config": {"x": 1}, "family": [{"id": TASK_ID, "input_args": {}}]}
    transport(lambda _: httpx.Response(200, json=context))
    brief = asyncio.run(bridge.get_task_context())
    assert brief["config"] == {"x": 1} and brief["family"] == [{"id": TASK_ID}]
    assert "input_args" not in brief["task"]
    transport(lambda _: httpx.Response(200, json={"content": "retained"}))
    for _ in range(3):
        row = asyncio.run(bridge.read_task_file("logs/long.json"))
    assert "run_analysis_script" in row["analysis_hint"] and row["content"] == "retained"


def test_script_waits_for_runner_and_file_listing_has_pages(bridge, transport):
    """Leave time for cleanup and bound broad discovery."""
    rows = [{"path": str(i)} for i in range(130)]
    _, options = transport(lambda _: httpx.Response(200, json={"files": rows}))
    asyncio.run(bridge.run_analysis_script(script="print(1)", timeout_seconds=300))
    assert options[0]["timeout"] > 300
    first = asyncio.run(bridge.list_task_files())
    assert first["next_offset"] == 100 and len(first["files"]) == 100
    assert asyncio.run(bridge.list_task_files(offset=100))["files"] == rows[100:]


@pytest.mark.parametrize("metric", [None, "fitness", "测试", """topic'); print('unused"""])
def test_population_figure_expands_to_a_literal_metric(bridge, transport, metric):
    """Send a fixed recipe, preserving exact metric identity and untrusted text as a literal."""
    requests, _ = transport(lambda _: httpx.Response(200, json={"id": "result"}))
    asyncio.run(bridge.run_analysis_script(task_id=TASK_ID, figure="population_distribution", metric=metric))
    body = json.loads(requests[0].content)
    assert body["task_id"] == TASK_ID and body["operation"] == "run_analysis_script"
    args = body["arguments"]
    assert set(args) == {"label", "script", "timeout_seconds", "refresh"}
    assert args["label"] == "population_distribution.py"
    call, = ast.parse(args["script"]).body[-1].body
    assert isinstance(call.value.func, ast.Name) and call.value.func.id == "plot"
    assert ast.literal_eval(call.value.keywords[0].value) == metric


@pytest.mark.parametrize(
    "options",
    [
        {"metric": "fitness"},
        {"figure": "population_distribution", "metric": " "},
        {"figure": "population_distribution", "script": "print(1)"},
        {"figure": "population_distribution", "script_id": "a" * 32},
        {"figure": "population_distribution", "comparison_task_id": TASK_ID},
    ],
)
def test_ambiguous_figure_options_fail_before_request(bridge, transport, options):
    """Do not silently ignore supplied input or read other measurements."""
    requests, _ = transport(lambda _: httpx.Response(200, json={}))
    with pytest.raises(ValueError):
        asyncio.run(bridge.run_analysis_script(**options))
    assert not requests


@pytest.mark.parametrize(("metric", "vector"), [(None, False), ("fitness", True)])
def test_population_figure_replays_from_portable_measurements(bridge, tmp_path, metric, vector):
    """Use the real analysis SDK for grouped and constant data, including explicit local PDF replay."""
    pytest.importorskip("matplotlib")
    image = pytest.importorskip("PIL.Image")
    sdk = BRIDGE_PATH.parents[2] / "src/backend/app/services/autodesign_analysis/llm4ad_analysis.py"
    shutil.copyfile(sdk, tmp_path / sdk.name)
    (tmp_path / "analysis.py").write_text(bridge._population_figure(metric), encoding="utf-8")
    common = {"count": 2, "total": 3, "failed": 1, "missing": 0, "generations": [], "islands": []}
    fitness = {
        **common, "metric": None, "median": 2, "q1": 1.5, "q3": 2.5,
        "bins": [{"low": 1, "high": 2, "count": 1}, {"low": 2, "high": 3, "count": 1}],
        "islands": [
            {"id": i, "count": 1, "min": i, "q1": i, "median": i, "q3": i, "max": i}
            for i in (1, 3)
        ],
    }
    raw = {
        **common, "metric": "fitness", "median": 0, "q1": 0, "q3": 0,
        "bins": [{"low": 0, "high": 0, "count": 2}],
    }
    population = {"source": "checkpoint", "partial": True, "generation": 7, "metrics": [fitness, raw]}
    (tmp_path / "measurements.json").write_text(json.dumps({"partial": True, "population": population}))
    args = [sys.executable, "-B", "analysis.py"]
    if vector:
        args.append("--pdf")
    run = subprocess.run(
        args, cwd=tmp_path, env={**os.environ, "MPLBACKEND": "Agg"}, check=True,
        capture_output=True, text=True, timeout=30,
    )
    assert "Partial coverage" in run.stdout
    png = tmp_path / "population.png"
    assert png.stat().st_size <= 2 * 1024**2
    with image.open(png) as picture:
        assert picture.info["dpi"][0] == pytest.approx(300, abs=0.1)
        assert picture.width * picture.height <= 16_000_000
        picture.verify()
    assert (tmp_path / "population.pdf").exists() == vector
    with (tmp_path / "population.csv").open() as stream:
        row = next(csv.DictReader(stream))
    assert row["median"] == ("2" if metric is None else "0")
    assert row["field"] == ("score" if metric is None else "metrics.fitness")
    with (tmp_path / "histogram.csv").open() as stream:
        bins = list(csv.DictReader(stream))
    assert sum(int(item["count"]) for item in bins) == 2
    assert bins[-1]["high_inclusive"] == "True"


@pytest.mark.parametrize(("configured", "expected"), [("10", 1230), ("2000", 2000)])
def test_validation_transport_waits_for_worker(bridge, transport, monkeypatch, configured, expected):
    """Allow worker completion and respect a longer configured HTTP timeout."""
    monkeypatch.setenv("LLM4AD_AUTODESIGN_TIMEOUT_SECONDS", configured)
    requests, options = transport(lambda request: httpx.Response(200, json={"status": "passed"}))
    asyncio.run(bridge.validate_project("/workspace/source/draft/task", timeout_seconds=600))
    assert options[0]["timeout"] == expected
    assert json.loads(requests[0].content)["arguments"]["timeout_seconds"] == 600


def test_validation_allows_configured_dependency_installation(bridge, transport, monkeypatch):
    """Match the execution service's allowance for preparing task dependencies."""
    monkeypatch.setenv("TASK_DEP_INSTALL_TIMEOUT", "1000")
    _, options = transport(lambda request: httpx.Response(200, json={"project_ready": True}))
    asyncio.run(bridge.validate_project("/workspace/source/draft/task", timeout_seconds=300))
    assert options[0]["timeout"] == 1330


@pytest.mark.parametrize("timeout", [0, -1, float("inf"), float("nan")])
def test_invalid_worker_timeout_fails_before_request(bridge, transport, timeout):
    """Reject invalid validation requests without side effects."""
    requests, _ = transport(lambda request: httpx.Response(200, json={}))
    with pytest.raises(ValueError, match="finite positive"):
        asyncio.run(bridge.validate_project("/workspace/source/draft/task", timeout_seconds=timeout))
    assert not requests


@pytest.mark.parametrize("missing", ["URL", "WORKSPACE_ID", "TOKEN"])
def test_missing_runtime_setting_is_actionable(bridge, monkeypatch, missing):
    """Name the absent setting without returning configured secret values."""
    name = f"LLM4AD_AUTODESIGN_{missing}"
    monkeypatch.delenv(name)
    with pytest.raises(RuntimeError, match=name) as error:
        asyncio.run(bridge.get_task_context())
    assert TOKEN not in str(error.value)


def test_backend_rejection_preserves_safe_diagnostics(bridge, transport):
    """Keep useful validation failures while removing reflected authentication."""
    requests, _ = transport(
        lambda request: httpx.Response(
            422,
            json={
                "detail": {
                    "error": "Evaluator accepted empty candidate",
                    "token": TOKEN,
                    "api_key": "another-secret",
                    "diagnostics": [f"reflected {TOKEN}"],
                }
            },
        )
    )
    with pytest.raises(RuntimeError, match="Evaluator accepted empty candidate") as error:
        asyncio.run(bridge.validate_project("/workspace/source/draft/task"))
    assert "HTTP 422" in str(error.value)
    assert TOKEN not in str(error.value)
    assert "another-secret" not in str(error.value)
    assert len(requests) == 1


@pytest.mark.parametrize("failure", [httpx.ReadTimeout, httpx.ConnectError])
def test_transport_failure_is_safe_and_does_not_retry(bridge, transport, failure):
    """Avoid duplicate starts or credential-bearing request exception output."""

    def fail(request):
        raise failure(f"request failed with {TOKEN}", request=request)

    requests, _ = transport(fail)
    with pytest.raises(RuntimeError) as error:
        asyncio.run(bridge.start_task(TASK_ID))
    assert TOKEN not in str(error.value)
    assert RUNTIME_URL not in str(error.value)
    assert "start" in str(error.value)
    assert len(requests) == 1
    if failure is httpx.ReadTimeout:
        assert "inspect task context" in str(error.value)


@pytest.mark.parametrize("response", [httpx.Response(502, text="internal proxy error"), httpx.Response(200, json=[])])
def test_invalid_response_is_not_mistaken_for_success(bridge, transport, response):
    """Require a backend response object and explain malformed responses."""
    transport(lambda request: response)
    with pytest.raises(RuntimeError, match="response"):
        asyncio.run(bridge.get_task_context())


def test_official_mcp_stdio_startup_and_schemas():
    """Discover the installed tool surface through a real MCP stdio session."""

    async def inspect():
        params = StdioServerParameters(command=sys.executable, args=[str(BRIDGE_PATH)])
        async with stdio_client(params) as (read, write), ClientSession(read, write) as session:
            await session.initialize()
            return {tool.name: tool.inputSchema for tool in (await session.list_tools()).tools}

    schemas = asyncio.run(inspect())
    assert set(schemas) == {
        "get_task_context",
        "get_experiment_summary",
        "query_experiment",
        "run_analysis_script",
        "get_analysis_output",
        "compare_experiments",
        "publish_design_artifact",
        "get_memory_context",
        "list_memory_cards",
        "save_memory_card",
        "update_project_name",
        "list_task_files",
        "read_task_file",
        "create_child_task",
        "patch_child_parameters",
        "patch_task_parameters",
        "sync_task_draft",
        "validate_project",
        "prepare_task",
        "start_task",
        "stop_task",
    }
    assert schemas["read_task_file"]["required"] == ["path"]
    assert "figure" in schemas["run_analysis_script"]["properties"]
    assert "metric" in schemas["run_analysis_script"]["properties"]
    assert schemas["patch_child_parameters"]["required"] == ["task_id", "config_patch"]
    assert schemas["list_task_files"]["properties"]["area"]["enum"] == ["input", "run", "draft", "references", "analysis"]
    assert schemas["create_child_task"]["properties"]["seed"]["enum"] == ["input", "best"]
    assert schemas["read_task_file"]["properties"]["end_line"]["default"] is None


def test_mutation_tools_require_explicit_version_identity(bridge):
    """Omitted identities cannot target an old conversation's default task."""
    for tool in (bridge.start_task, bridge.stop_task, bridge.create_child_task, bridge.sync_task_draft):
        with pytest.raises(TypeError):
            asyncio.run(tool())
