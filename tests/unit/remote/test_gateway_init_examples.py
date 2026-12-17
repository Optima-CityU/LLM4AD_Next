"""Verify that one init command exports built-in examples and readable instructions."""

import json
import os
import subprocess

import pytest
from typer.testing import CliRunner

from llm4ad.gateway import scaffold
from llm4ad.gateway.cli import app
from llm4ad.gateway.examples.filament_fsr import TASK_TEMPLATE

pytestmark = pytest.mark.unit
USER = "00000000-0000-0000-0000-000000000001"


def test_filament_init_exports_instructions_task_and_original_deployment(tmp_path, gateway_compose):
    """Make the complete selected case inspectable without source-path lookup."""
    root = tmp_path / "filament example"
    result = CliRunner().invoke(
        app,
        [
            "init",
            str(root),
            "--adapter",
            "filament",
            "--name",
            "Phone lab",
            "--server",
            "https://platform.example.org",
            "--allow-user",
            USER,
        ],
    )

    assert result.exit_code == 0, result.output
    assert str(root / "README.md") in result.output
    assert "FsrEasuL" in (root / "README.md").read_text(encoding="utf-8")
    assert (root / "task/config.yaml").read_bytes() == (TASK_TEMPLATE / "config.yaml").read_bytes()
    assert (root / "task/algorithm/ffx_fsr1_mobile.glsl").read_bytes() == (
        TASK_TEMPLATE / "algorithm/ffx_fsr1_mobile.glsl"
    ).read_bytes()
    assert (root / "CMakeLists.txt").is_file()
    assert (root / "deployment/build_resources.py").is_file()
    assert (root / "state").is_dir()
    assert not (root / "compose.yaml").exists()
    assert (root / "deployment/compose.yaml").is_file()
    environment = (root / "deployment/.env").read_text(encoding="utf-8")
    assert 'LLM4AD_SERVER_URL="https://platform.example.org"' in environment
    assert 'LLM4AD_GATEWAY_NAME="Phone lab"' in environment
    assert f'LLM4AD_ALLOWED_USER_IDS="{USER}"' in environment
    state_dir = json.dumps(str(root / "state"), ensure_ascii=False)
    assert f"LLM4AD_GATEWAY_DATA_DIR={state_dir}" in environment

    if gateway_compose is not None:
        configuration = subprocess.run(
            [
                *gateway_compose,
                "--env-file",
                str(root / "deployment/.env"),
                "-f",
                str(root / "deployment/compose.yaml"),
                "config",
                "--format",
                "json",
            ],
            env={"PATH": os.defpath, "FILAMENT_DEVICE": "USB_FIXTURE"},
            capture_output=True,
            encoding="utf-8",
            timeout=20,
        )
        assert configuration.returncode == 0, configuration.stderr
        gateway = json.loads(configuration.stdout)["services"]["gateway"]
        assert gateway["environment"]["LLM4AD_SERVER_URL"] == "https://platform.example.org"
        assert gateway["environment"]["LLM4AD_GATEWAY_NAME"] == "Phone lab"
        assert gateway["volumes"][0]["source"] == str(root / "state")
        assert gateway["build"]["context"] == str(root)


@pytest.mark.parametrize("adapter", ["example", "hgamey"])
def test_other_builtin_examples_use_the_same_init_interface(tmp_path, adapter):
    """Keep built-in selection generic and always provide local instructions."""
    root = tmp_path / adapter
    result = CliRunner().invoke(app, ["init", str(root), "--adapter", adapter])
    assert result.exit_code == 0, result.output
    assert (root / "README.md").is_file()
    assert (root / "evaluator.py").is_file()
    assert (root / "deployment/compose.yaml").is_file()
    environment = (root / "deployment/.env").read_text(encoding="utf-8")
    assert f'LLM4AD_GATEWAY_ADAPTER="{adapter}"' in environment


def test_default_custom_init_includes_a_readme(tmp_path):
    """Retain the original custom starter and add usable instructions."""
    result = CliRunner().invoke(app, ["init", str(tmp_path)])
    assert result.exit_code == 0, result.output
    assert (tmp_path / "README.md").is_file()
    assert (tmp_path / "evaluator.py").is_file()
    assert (tmp_path / "compose.yaml").is_file()


def test_example_init_refuses_existing_files_before_writing(tmp_path):
    """Protect user edits without leaving a partially exported example."""
    (tmp_path / "README.md").write_text("keep my instructions")
    result = CliRunner().invoke(app, ["init", str(tmp_path), "--adapter", "filament"])
    assert result.exit_code != 0
    assert (tmp_path / "README.md").read_text() == "keep my instructions"
    assert not (tmp_path / "task").exists()
    assert not (tmp_path / "deployment").exists()


def test_unknown_example_does_not_create_a_workspace(tmp_path):
    """Fail before creating directories when an adapter name is unknown."""
    root = tmp_path / "unknown"
    result = CliRunner().invoke(app, ["init", str(root), "--adapter", "unknown"])
    assert result.exit_code != 0
    assert "Choose an adapter" in result.output
    assert not root.exists()


def test_shared_resource_loader_keeps_binary_data_and_executable_permissions(tmp_path, monkeypatch):
    """Copy source resources faithfully while excluding local state and credentials."""
    source = tmp_path / "resources"
    (source / "assets").mkdir(parents=True)
    (source / "assets/data.bin").write_bytes(b"\x00\xff\x80")
    # Windows infers execute bits from the extension, POSIX from chmod.
    (source / "tool.cmd").write_text("@exit /b 0\n")
    (source / "tool.cmd").chmod(0o755)
    (source / ".env").write_text("PRIVATE_KEY=private")
    (source / "state").mkdir()
    (source / "state/token").write_text("private")
    (source / "runs").mkdir()
    (source / "runs/result.json").write_text("private")
    monkeypatch.setattr(scaffold, "files", lambda _package: source)
    modes = {}

    contents = scaffold.example_contents("example", modes=modes)

    assert contents["assets/data.bin"] == b"\x00\xff\x80"
    assert "README.md" in contents
    assert modes["tool.cmd"] == 0o755
    assert modes["assets/data.bin"] == 0o644
    assert ".env" not in contents and "state/token" not in contents
    assert "runs/result.json" not in contents
