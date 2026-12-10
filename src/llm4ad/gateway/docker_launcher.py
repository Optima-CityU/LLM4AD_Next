"""Launch Docker gateways using the shared scaffold and optional example recipes."""

from __future__ import annotations

import hashlib
import os
import platform
import shutil
import subprocess
from pathlib import Path

import yaml

from llm4ad import __version__
from llm4ad.gateway.scaffold import initialize
from llm4ad.gateway.sdk.storage import persist
from llm4ad.gateway.settings import GatewaySettings

EXAMPLES = {"example": "basic", "hgamey": "hgamey", "filament": "filament_fsr"}


def prepare_workspace(root: Path, adapter: str = "example") -> Path:
    """Initialize the existing shared scaffold and copy optional example resources.

    Args:
        root: Persistent user-owned gateway directory.
        adapter: Selected built-in or custom evaluator adapter.

    Returns:
        Directory containing the managed Docker project.
    """
    workspace = root / "docker" / adapter
    marker = workspace / ".llm4ad-managed.json"
    if any(parent.is_symlink() for parent in (workspace, *workspace.parents)):
        raise ValueError(f"Docker workspace must not contain symlinks: {workspace}")
    if workspace.exists() and any(workspace.iterdir()) and not marker.is_file():
        raise ValueError(f"Docker workspace is not managed by LLM4AD: {workspace}")
    if not marker.is_file():
        initialize(workspace)
        (workspace / ".dockerignore").write_text(
            ".env*\nstate/\ncompose.launch.json\n.llm4ad-managed.json\n**/__pycache__/\n",
            encoding="utf-8",
        )
    if adapter in EXAMPLES:
        source = Path(__file__).parent / "examples" / EXAMPLES[adapter]
        destination = workspace / "example"
        if destination.exists() and any(path.is_symlink() for path in destination.rglob("*")):
            raise ValueError(f"Docker workspace must not contain symlinks: {destination}")
        if destination.is_symlink():
            raise ValueError(f"Docker workspace must not contain symlinks: {destination}")
        shutil.copytree(
            source,
            destination,
            dirs_exist_ok=True,
            ignore=shutil.ignore_patterns(
                ".env*", ".git", "__pycache__", "*.pyc", "state", "wheels"
            ),
        )
    (root / "state").mkdir(parents=True, exist_ok=True)
    persist(marker, {"adapter": adapter, "sdk_version": __version__})
    return workspace


def _recipe(workspace: Path) -> tuple[dict, dict]:
    """Load an example recipe when provided, otherwise use the shared template."""
    deployment = workspace / "example/deployment"
    metadata = {}
    environment_template = deployment / "env.example"
    metadata["environment_keys"] = (
        [
            line.partition("=")[0].strip()
            for line in environment_template.read_text(encoding="utf-8").splitlines()
            if "=" in line and not line.lstrip().startswith("#")
        ]
        if environment_template.is_file()
        else []
    )
    recipe = deployment / "compose.yaml"
    if not recipe.is_file():
        recipe = workspace / "compose.yaml"
    document = yaml.safe_load(recipe.read_text(encoding="utf-8"))
    service = document["services"]["gateway"]
    build = service["build"]
    context = (recipe.parent / build.get("context", ".")).resolve()
    build["context"] = str(context)
    (context / "wheels").mkdir(exist_ok=True)
    (recipe.parent / "wheels").mkdir(exist_ok=True)
    if "env_file" in service:
        service["env_file"] = [str(workspace / ".env")]
    volumes = []
    for volume in service.get("volumes", []):
        if volume.startswith("./") or volume.startswith("../"):
            source, separator, target = volume.partition(":")
            volume = str((recipe.parent / source).resolve()) + separator + target
        volumes.append(volume)
    service["volumes"] = volumes
    return document, metadata


def launch_docker(settings: GatewaySettings, environment: dict, *, ui: bool = True) -> str:
    """Prepare and start any configured adapter with the common Docker flow.

    Args:
        settings: Validated gateway connection and identity configuration.
        environment: Runtime environment, including adapter-specific parameters.
        ui: Whether the container should serve its local dashboard.

    Returns:
        Local dashboard URL.
    """
    if shutil.which("docker") is None:
        raise ValueError("Install Docker Engine and Docker Compose before using --docker")
    settings.require_ready()
    root = Path(settings.state_dir)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    workspace = prepare_workspace(root, settings.adapter)
    document, metadata = _recipe(workspace)
    service = document["services"]["gateway"]
    host_network = service.get("network_mode") == "host"
    if host_network and platform.system() != "Linux":
        raise ValueError("This example's Docker recipe requires a Linux host")
    if service.get("platform") == "linux/amd64" and platform.machine().lower() not in {
        "x86_64",
        "amd64",
    }:
        raise ValueError("This example's Docker recipe requires an x86-64 host")
    values = settings.environment(environment)
    values.update(
        LLM4AD_GATEWAY_DATA_DIR=str(root / "state"),
        LLM4AD_GATEWAY_ENV_FILE=str(workspace / ".env"),
    )
    suffix = hashlib.sha256(str(root).encode()).hexdigest()[:12]
    project = f"llm4ad-gateway-{settings.adapter}-{suffix}"
    service["image"] = f"llm4ad-gateway-{settings.adapter}:{__version__}-{suffix}"
    uid = getattr(os, "getuid", lambda: 1000)()
    gid = getattr(os, "getgid", lambda: 1000)()
    service["user"] = f"{uid}:{gid}"
    service.setdefault("environment", {}).update(
        LLM4AD_SERVER_URL=settings.server,
        LLM4AD_GATEWAY_NAME=settings.name,
        LLM4AD_ALLOWED_USER_IDS=",".join(settings.allowed_users),
        LLM4AD_GATEWAY_ADAPTER=settings.adapter,
        LLM4AD_EVALUATOR=(settings.evaluator or "") if settings.adapter == "custom" else "",
        LLM4AD_GATEWAY_CONCURRENCY=str(settings.concurrency),
        LLM4AD_GATEWAY_UI=str(ui).lower(),
        LLM4AD_GATEWAY_UI_HOST=settings.ui_host if host_network else "0.0.0.0",
        LLM4AD_GATEWAY_UI_PORT=str(settings.ui_port if host_network else 8768),
    )
    for key in metadata["environment_keys"]:
        if key in values and key not in service["environment"]:
            service["environment"][key] = str(values[key])
    if settings.adapter == "custom":
        service["volumes"] = [f"{workspace}:/evaluator:ro", f"{root / 'state'}:/state"]
        specification = settings.evaluator_spec
        module, _, class_name = specification.rpartition(":")
        if module.endswith(".py"):
            source = Path(module).expanduser().resolve()
            if not source.is_file():
                raise ValueError(f"Evaluator file does not exist: {source}")
            service["volumes"] = [f"{source.parent}:/evaluator:ro", f"{root / 'state'}:/state"]
            service["environment"]["LLM4AD_EVALUATOR"] = f"/evaluator/{source.name}:{class_name}"
            requirements = source.parent / "requirements.txt"
            if requirements.is_file():
                shutil.copyfile(requirements, workspace / "requirements.txt")
    if host_network:
        service.pop("ports", None)
    proxies = {
        key: None
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")
        if values.get(key)
    }
    if proxies:
        service["build"].setdefault("args", {}).update(proxies)
        if platform.system() == "Linux":
            service["build"]["network"] = "host"
    compose = workspace / "compose.launch.json"
    persist(compose, document)
    command = [
        "docker",
        "compose",
        "--project-name",
        project,
        "-f",
        str(compose),
        "up",
        "-d",
        "--build",
        "--wait",
        "--wait-timeout",
        "900",
        "gateway",
    ]
    print(
        "Preparing the Docker gateway; first startup downloads and builds dependencies.", flush=True
    )
    result = subprocess.run(command, env=values, check=False)
    if result.returncode:
        raise OSError(
            f"Docker Compose failed with exit code {result.returncode}; inspect the output above"
        )
    persist(
        root / "docker-launch.json",
        {"project": project, "workspace": str(workspace), "sdk_version": __version__},
    )
    host = "127.0.0.1" if settings.ui_host in {"0.0.0.0", "::"} else settings.ui_host
    return f"http://{host}:{settings.ui_port}"
