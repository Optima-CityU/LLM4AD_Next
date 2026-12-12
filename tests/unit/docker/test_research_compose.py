"""Check research container settings in rendered Compose configurations."""

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

DOCKER = Path(__file__).resolve().parents[3] / "docker"
APP_SERVICES = ("backend", "worker", "research-worker", "remote-evaluation-worker")


def _render(folder: Path, *files: str, **overrides: str) -> dict:
    """Render an isolated project without using developer secrets or starting containers."""
    env = {key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ}
    env.update(overrides)
    if (
        not shutil.which("docker")
        or subprocess.run(["docker", "compose", "version"], env=env, capture_output=True).returncode
    ):
        pytest.skip("Docker Compose is not installed")
    shutil.copyfile(DOCKER / ".env.develop.local.example", folder / ".env")
    shutil.copyfile(DOCKER / "compose.yml", folder / "compose.yml")
    args = ["docker", "compose", "--project-directory", str(folder)]
    for name in files:
        shutil.copyfile(DOCKER / name, folder / name)
        args.extend(["-f", str(folder / name)])
    result = subprocess.run(
        [*args, "config", "--format", "json"], env=env, capture_output=True, text=True, check=True
    )
    return json.loads(result.stdout)["services"]


@pytest.mark.parametrize(
    "files", [("compose.yml",), ("compose.yml", "compose.swr.yml"), ("compose-cloud.yml",)]
)
def test_research_services_use_the_deployed_image_and_proxy(tmp_path: Path, files: tuple[str, ...]):
    """All dynamically created containers default to the deployed task runner."""
    # Select the internal Compose defaults instead of the host development URLs.
    services = _render(
        tmp_path,
        *files,
        TAG="review",
        SWR_REGISTRY="example.invalid/registry",
        LLM_PROXY_BASE_URL="",
        CHAT_TUNE_CONTAINER_NETWORK="",
        PAPER_MODEL_MAX_RETRIES="",
        PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS="",
        PAPER_MODEL_WRITE_TIMEOUT_SECONDS="",
        PAPER_MODEL_MAX_RETRY_WAIT_SECONDS="",
    )
    image = services["task-runner"]["image"]
    assert image.endswith(":review")
    for service in APP_SERVICES:
        env = services[service]["environment"]
        for key in ("TASK_RUNNER_IMAGE", "KNOWLEDGE_PARSER_IMAGE", "RESEARCH_RUNNER_IMAGE"):
            assert env[key] == image
        assert env["LLM_PROXY_BASE_URL"] == "http://backend:8000/api/v1/llm4ad/llmproxy"
        assert env["CHAT_TUNE_CONTAINER_NETWORK"] == "true"
        assert env["PAPER_MODEL_MAX_RETRIES"] == "4"
        assert env["PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS"] == "5"
        assert env["PAPER_MODEL_WRITE_TIMEOUT_SECONDS"] == "30"
        assert env["PAPER_MODEL_MAX_RETRY_WAIT_SECONDS"] == "60"


def test_host_development_and_legacy_wait_override(tmp_path: Path):
    """The development example uses the host and retains existing wait overrides."""
    services = _render(
        tmp_path,
        "compose.yml",
        COMPOSE_PROJECT_NAME="separate-stack",
        PAPER_MODEL_MAX_RETRY_WAIT_SECONDS="",
        PAPER_MODEL_FIRST_RESPONSE_TIMEOUT_SECONDS="42",
    )
    for service in APP_SERVICES:
        env = services[service]["environment"]
        assert env["DOCKER_NETWORK_NAME"] == "separate-stack_default"
        assert env["CHAT_TUNE_CONTAINER_NETWORK"] == "false"
        assert (
            env["LLM_PROXY_BASE_URL"] == "http://host.docker.internal:8000/api/v1/llm4ad/llmproxy"
        )
        assert env["LLM_PROXY_ENABLE"] == "false"
        assert env["PAPER_MODEL_MAX_RETRIES"] == "4"
        assert env["PAPER_MODEL_MAX_RETRY_WAIT_SECONDS"] == "42"


def test_explicit_research_settings_are_respected(tmp_path: Path):
    """Retain independent image pins, zero retries and the actual project mount."""
    overrides = {
        "KNOWLEDGE_PARSER_IMAGE": "example.invalid/custom/parser:exact",
        "RESEARCH_RUNNER_IMAGE": "example.invalid/custom/research:exact",
        "TASK_RUNNER_IMAGE": "example.invalid/custom/task:exact",
        "LLM_PROXY_BASE_URL": "http://proxy:8000/api/v1/llm4ad/llmproxy",
        "PAPER_MODEL_MAX_RETRIES": "0",
        "PAPER_MODEL_RETRY_DELAY_SECONDS": "2",
        "PAPER_MODEL_NATIVE_RETRY_DELAY_SECONDS": "8",
        "PAPER_MODEL_MAX_RETRY_WAIT_SECONDS": "72",
        "PAPER_MODEL_WRITE_TIMEOUT_SECONDS": "43",
        "HOST_PROJECT_HOME": "/srv/projects",
        "DOCKER_PROJECT_HOME": "/workspaces",
        "PROJECT_NAME": "review-instance",
    }
    services = _render(tmp_path, "compose.yml", "compose.swr.yml", **overrides)
    for service in APP_SERVICES:
        env = services[service]["environment"]
        assert {key: env[key] for key in overrides} == overrides
        assert env["DOCKER_NETWORK_NAME"] == "review-instance_default"
        assert any(
            mount["source"] == "/srv/projects" and mount["target"] == "/workspaces"
            for mount in services[service]["volumes"]
        )
