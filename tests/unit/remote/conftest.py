"""Shared gateway test fixtures."""

import os
import shutil
import subprocess

import pytest


@pytest.fixture
def gateway_compose(tmp_path):
    """Return an isolated Compose command when the Docker CLI has the plugin."""
    docker = shutil.which("docker")
    if docker is None:
        return None
    configuration = tmp_path / "docker-config"
    configuration.mkdir()
    command = [docker, "--config", str(configuration), "compose"]
    version = subprocess.run(
        [*command, "version"], env={"PATH": os.defpath}, capture_output=True, timeout=10
    )
    return command if version.returncode == 0 else None
