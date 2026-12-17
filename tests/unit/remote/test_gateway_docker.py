"""Exercise the shared Docker entry point across built-in and custom adapters."""

import json
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from typer.testing import CliRunner

from llm4ad.gateway import docker_launcher
from llm4ad.gateway.cli import app
from llm4ad.gateway.settings import GatewaySettings

pytestmark = pytest.mark.unit
USER = "00000000-0000-0000-0000-000000000001"


@pytest.mark.parametrize("adapter", ["example", "filament"])
def test_cli_uses_the_same_docker_launcher(tmp_path, monkeypatch, adapter):
    """Route adapters through the common launcher without loading the host dashboard."""
    calls = []

    def launch(settings, environment, *, ui):
        calls.append((settings, environment, ui))
        return "http://127.0.0.1:8768"

    monkeypatch.setattr(docker_launcher, "launch_docker", launch)
    result = CliRunner().invoke(
        app,
        [
            "start",
            "--adapter",
            adapter,
            "--docker",
            "--allow-user",
            USER,
            "--state-dir",
            str(tmp_path),
        ],
    )

    assert result.exit_code == 0, result.output
    assert calls[0][0].adapter == adapter
    assert calls[0][0].allowed_users == [USER]
    assert "ready" in result.output


@pytest.mark.parametrize("adapter", ["example", "filament"])
def test_shared_launcher_renders_existing_recipes_and_preserves_state(
    tmp_path, monkeypatch, adapter, gateway_compose
):
    """Check both launches on every host and render the recipes when Compose is installed."""
    monkeypatch.setattr(docker_launcher.shutil, "which", lambda name: "docker")
    monkeypatch.setattr(docker_launcher.platform, "system", lambda: "Linux")
    monkeypatch.setattr(docker_launcher.platform, "machine", lambda: "x86_64")
    execute = subprocess.run
    configurations = []

    def run(command, *, env, check):
        assert command[:2] == ["docker", "compose"]
        assert "--build" in command and "--wait" in command
        compose = command[command.index("-f") + 1]
        gateway = json.loads(Path(compose).read_bytes())["services"]["gateway"]
        assert env["LLM4AD_GATEWAY_DATA_DIR"] == str(tmp_path / "state")
        if adapter == "filament":
            assert env["FILAMENT_DEVICE"] == "fixture-device"
            assert gateway["environment"]["FILAMENT_DEVICE"].startswith("${FILAMENT_DEVICE:")
            assert len(gateway["volumes"]) == 1
            assert gateway["volumes"][0].startswith("${LLM4AD_GATEWAY_DATA_DIR:")
            assert gateway["volumes"][0].endswith(":/state")
        else:
            assert "${LLM4AD_GATEWAY_UI_PORT:-8768}:8768" in gateway["ports"][0]
        if gateway_compose is not None:
            result = execute(
                [*gateway_compose, "--env-file", os.devnull, "-f", compose, "config", "--format", "json"],
                env=env,
                capture_output=True,
                encoding="utf-8",
                timeout=20,
            )
            assert result.returncode == 0, result.stderr
            gateway = json.loads(result.stdout)["services"]["gateway"]
            if adapter == "filament":
                assert gateway["environment"]["FILAMENT_DEVICE"] == "fixture-device"
                assert [volume["target"] for volume in gateway["volumes"]] == ["/state"]
                assert gateway["volumes"][0]["source"] == str(tmp_path / "state")
            else:
                assert gateway["ports"][0]["published"] == "8768"
        configurations.append(gateway)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(docker_launcher.subprocess, "run", run)
    settings = GatewaySettings(adapter=adapter, allowed_users=[USER], state_dir=str(tmp_path))
    (tmp_path / "state").mkdir()
    identity = tmp_path / "state/identity.json"
    identity.write_text('"existing-identity"')
    environment = {"PATH": os.defpath, "UNRELATED_API_KEY": "private"}
    if adapter == "filament":
        environment["FILAMENT_DEVICE"] = "fixture-device"

    docker_launcher.launch_docker(settings, environment)
    first = json.loads((tmp_path / "docker-launch.json").read_text())
    docker_launcher.launch_docker(settings, environment)

    assert identity.read_text() == '"existing-identity"'
    assert json.loads((tmp_path / "docker-launch.json").read_text()) == first
    assert len(configurations) == 2
    assert configurations[0] == configurations[1]
    gateway = configurations[0]
    assert gateway["environment"]["LLM4AD_GATEWAY_ADAPTER"] == adapter
    assert "UNRELATED_API_KEY" not in gateway["environment"]
    assert (tmp_path / "docker" / adapter / "Dockerfile").is_file()
    if adapter == "filament":
        assert gateway["build"]["dockerfile"] == "deployment/Dockerfile"
        assert "FILAMENT_WORK_DIR" not in gateway["environment"]
    else:
        assert gateway["environment"]["LLM4AD_GATEWAY_UI_HOST"] == "0.0.0.0"


def test_custom_evaluator_keeps_sibling_imports_and_requirements(tmp_path, monkeypatch):
    """Use the shared template while mounting a complete custom evaluator directory."""
    monkeypatch.setattr(docker_launcher.shutil, "which", lambda name: "/usr/bin/docker")
    monkeypatch.setattr(
        docker_launcher.subprocess, "run", lambda *args, **kwargs: SimpleNamespace(returncode=0)
    )
    source = tmp_path / "custom"
    source.mkdir()
    (source / "evaluator.py").write_text("class Evaluator: pass\n")
    (source / "requirements.txt").write_text("numpy\n")
    root = tmp_path / "gateway"
    settings = GatewaySettings(
        adapter="custom",
        evaluator=f"{source / 'evaluator.py'}:Evaluator",
        allowed_users=[USER],
        state_dir=str(root),
    )

    docker_launcher.launch_docker(settings, {})

    workspace = root / "docker/custom"
    gateway = json.loads((workspace / "compose.launch.json").read_text())["services"]["gateway"]
    assert gateway["environment"]["LLM4AD_EVALUATOR"] == "/evaluator/evaluator.py:Evaluator"
    assert gateway["volumes"] == [f"{source}:/evaluator:ro", f"{root / 'state'}:/state"]
    assert (workspace / "requirements.txt").read_text() == "numpy\n"


def test_generated_workspace_protects_unrelated_files(tmp_path):
    """Refuse to overwrite an existing user-owned directory."""
    workspace = tmp_path / "docker/filament"
    workspace.mkdir(parents=True)
    source = workspace / "Dockerfile"
    source.write_text("user-owned")
    with pytest.raises(ValueError, match="not managed"):
        docker_launcher.prepare_workspace(tmp_path, "filament")
    assert source.read_text() == "user-owned"
