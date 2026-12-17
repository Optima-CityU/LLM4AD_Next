"""Create editable gateway workspaces from resources shipped in the SDK wheel."""

import json
from importlib import import_module
from importlib.resources import files
from importlib.resources.abc import Traversable
from pathlib import Path, PurePosixPath

from llm4ad import __version__
from llm4ad.gateway.configuration import user_ids, validate_server
from llm4ad.gateway.settings import ADAPTERS

RESOURCES = {
    "templates/custom/Dockerfile": "Dockerfile",
    "templates/custom/compose.yaml": "compose.yaml",
    "templates/custom/compose.ui.yaml": "compose.ui.yaml",
    "templates/custom/env.example": ".env.example",
    "examples/basic/evaluator.py": "evaluator.py",
    "examples/basic/runner.py": "runner.py",
    "examples/basic/candidate/solution.py": "candidate/solution.py",
}


def example_contents(adapter: str, *, modes: dict[str, int] | None = None) -> dict[str, bytes]:
    """Read a packaged example and its declared supplementary workspace resources.

    Args:
        adapter: Name of a built-in adapter registered by the gateway SDK.
        modes: Optional output mapping for executable file permissions.

    Returns:
        Relative workspace paths and their original file contents.
    """
    if adapter not in ADAPTERS:
        raise ValueError(f"Choose an adapter from: custom, {', '.join(ADAPTERS)}")
    package = import_module(ADAPTERS[adapter].split(":", 1)[0].rsplit(".", 1)[0])
    contents: dict[str, bytes] = {}

    def collect(source: Traversable, prefix: str = "") -> None:
        for entry in source.iterdir():
            name = entry.name
            if (
                name in {".git", "__pycache__", "state", "wheels", "runs"}
                or name.startswith(".env")
                or name.startswith(".llm4ad-gateway")
                or name.endswith((".pyc", ".whl"))
            ):
                continue
            relative = f"{prefix}/{name}" if prefix else name
            if entry.is_dir():
                collect(entry, relative)
            elif entry.is_file():
                contents[relative] = entry.read_bytes()
                if modes is not None and isinstance(entry, Path):
                    modes[relative] = 0o755 if entry.stat().st_mode & 0o111 else 0o644

    collect(files(package))
    for prefix, source in getattr(package, "WORKSPACE_RESOURCES", {}).items():
        relative = PurePosixPath(prefix)
        if relative.is_absolute() or ".." in relative.parts or not relative.parts:
            raise ValueError(f"Invalid example resource path: {prefix}")
        collect(source, str(relative))
    if "README.md" not in contents:
        contents["README.md"] = (
            f"# LLM4AD {adapter} evaluator example\n\n"
            "Inspect the evaluator sources and `deployment/env.example` before starting. "
            "The deployment directory contains the Docker recipe and generated `.env`.\n\n"
            "The common Docker entry point also starts this installed adapter:\n\n"
            "```bash\n"
            f"llm4ad evaluator-gateway start --adapter {adapter} --docker "
            "--allow-user YOUR_USER_UUID --state-dir ./gateway-state\n"
            "```\n\n"
            "Provide the device and resource environment variables required by the selected example.\n"
        ).encode()
    return contents


def _environment(template: bytes, values: dict[str, str]) -> bytes:
    """Fill declared environment keys while preserving example-specific instructions."""
    lines = []
    seen = set()
    for line in template.decode("utf-8").splitlines():
        key, separator, _ = line.partition("=")
        if separator and key.strip() in values:
            key = key.strip()
            line = f"{key}={json.dumps(values[key], ensure_ascii=False)}"
            seen.add(key)
        lines.append(line)
    lines.extend(
        f"{key}={json.dumps(value, ensure_ascii=False)}"
        for key, value in values.items()
        if key not in seen
    )
    return ("\n".join(lines) + "\n").encode("utf-8")


def initialize(
    directory: Path,
    *,
    server: str | None = None,
    name: str = "local-evaluator",
    allowed_users: list[str] | None = None,
    adapter: str = "custom",
) -> list[Path]:
    """Write a complete workspace without overwriting any existing destination.

    Args:
        directory: Empty or partially populated user-owned destination.
        server: Optional platform base URL for the generated environment.
        name: Human-readable gateway name.
        allowed_users: Explicit platform user UUIDs.
        adapter: Built-in example to export, or custom for the original starter.

    Returns:
        Paths of the generated workspace files.
    """
    if not name.strip() or "\n" in name or "\r" in name:
        raise ValueError("name must be a nonempty single line")
    server = validate_server(server) if server else "https://llm4ad-next.cn"
    allowed = user_ids(allowed_users or [])
    root = directory.expanduser().absolute()
    substitutions = {
        "SDK_VERSION": __version__,
        "SERVER": json.dumps(server),
        "NAME": json.dumps(name, ensure_ascii=False),
        "USERS": json.dumps(",".join(allowed)),
    }
    resources = files("llm4ad.gateway")
    modes: dict[str, int] = {}
    if adapter == "custom":
        contents: dict[str, bytes] = {}
        sources = dict(RESOURCES)
        if resources.joinpath("templates/custom/README.md").is_file():
            sources["templates/custom/README.md"] = "README.md"
        for source, target in sources.items():
            content = resources.joinpath(source).read_text(encoding="utf-8")
            for key, value in substitutions.items():
                content = content.replace("{{" + key + "}}", value)
            contents[target] = content.encode("utf-8")
        contents[".env"] = contents[".env.example"]
        contents["requirements.txt"] = b"# Add dependencies required by your evaluator.\n"
        contents[".gitignore"] = b".env\nstate/\n.llm4ad-gateway*/\nwheels/*.whl\n__pycache__/\n"
        contents["wheels/.gitkeep"] = b""
    else:
        contents = example_contents(adapter, modes=modes)
        contents["deployment/.env"] = _environment(
            contents.get("deployment/env.example", b""),
            {
                "LLM4AD_SERVER_URL": server,
                "LLM4AD_GATEWAY_NAME": name,
                "LLM4AD_ALLOWED_USER_IDS": ",".join(allowed),
                "LLM4AD_GATEWAY_ADAPTER": adapter,
                "LLM4AD_PACKAGE": f"llm4ad-next=={__version__}",
                "LLM4AD_GATEWAY_ENV_FILE": str(root / "deployment/.env"),
                "LLM4AD_GATEWAY_DATA_DIR": str(root / "state"),
            },
        )
        contents[".gitignore"] = b"deployment/.env\nstate/\ndeployment/wheels/*.whl\n__pycache__/\n"
        contents["deployment/wheels/.gitkeep"] = b""
        contents["state/.gitkeep"] = b""
    for target in contents:
        path = root / target
        if path.exists() or path.is_symlink():
            raise FileExistsError(f"Refusing to overwrite {path}")
        for parent in path.parents:
            if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
                raise ValueError(f"Destination parent must be a regular directory: {parent}")
    for target, payload in contents.items():
        path = root / target
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as stream:
            stream.write(payload)
        if target in modes:
            path.chmod(modes[target])
    return [root / target for target in contents]
