"""Portable saved evolution parameters and account-local model resolution."""

import math
import re
import uuid
from pathlib import Path, PurePosixPath
from typing import Any

from llm4ad.config import AppConfig
from sqlmodel import Session, or_, select

from app import models

_ROLES = ("planner", "coder", "evaluator")
_PRIVATE_NAMES = {
    ".git",
    ".gitmodules",
    ".gitconfig",
    ".git-credentials",
    ".hg",
    ".svn",
    ".netrc",
    "_netrc",
    ".npmrc",
    ".pypirc",
    ".ssh",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".config",
    ".gnupg",
    ".llm4ad",
    ".claude",
    ".codex",
    ".vscode",
    ".idea",
    ".opencode",
    ".mcp.json",
    ".s3cfg",
    ".bash_history",
    ".zsh_history",
    ".htpasswd",
    "auth.json",
    "pip.conf",
    ".app_config.json",
    ".final_state.json",
    ".events.jsonl",
    ".evaluation-outbox",
    ".remote-evaluation",
    ".autodesign-journal",
    "offline-git",
    "pinned_memory.json",
    ".venv",
    "venv",
    "__pycache__",
    "node_modules",
    ".cache",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "id_rsa",
    "id_ed25519",
    "id_dsa",
    "id_ecdsa",
    "kubeconfig",
}
_PRIVATE_FILE = re.compile(
    r"(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|api[-_]?keys?|private[-_]?key|service[-_]?account)(?:$|[._-])"
)
_PRIVATE_KEY = re.compile(
    r"(?:api_?key|auth_?token|access_?key|token(?:$|_ref|_env)|password|passwd|secret|credential|authorization|cookie|"
    r"private_?key|(?:^|_)headers?$|endpoint$|base_?url|proxy_?url|upstream_?url|gateway_?url|key_(?:ref|env)|"
    r"(?:user|project|provider|account|session|team|gateway|task|execution|owner|binding|agent|app|tenant|workspace|run)_?ids?$)",
    re.I,
)
_PRIVATE_VALUE = re.compile(
    r"\$\{|\$(?:\w*_(?:TOKEN|KEY|PASSWORD|SECRET))\b|\{accessToken\}|"
    r"\b(?:vault|secret|env|file|credential):[/\w]|://[^/\s]*@|"
    r"\b(?:bearer\s+\S+|basic\s+(?=[a-z0-9+/]*[\d+/=])[a-z0-9+/]{8,}=*)|\b(?:sk-|gh[pousr]_)[a-z0-9_-]{8,}|"
    r"\bAKIA[A-Z0-9]{16}\b|\beyJ[\w-]+\.[\w-]+\.|-----BEGIN [^\n]*PRIVATE KEY|"
    r"(?:api[-_]?key|password|secret|token|authorization)\s*[:=]\s*\S|"
    r"\b(?:https?|wss?|s3|redis|postgres(?:ql)?|ssh|ftp)://(?:[^/\s]+@|localhost\b|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)",
    re.I,
)
_PATH_KEY = re.compile(r"(?:^|_)(?:paths?|files?|filenames?|dirs?|directory|executable|cwd|root)$")
_PATH_LIKE = re.compile(r"^(?:/|\\\\|~[/\\]|[a-zA-Z]:[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)")
_TEXT_FIELDS = {"background", "prompt_template", "mutation_prompt_template", "description_en", "description_zh"}
_GATEWAY_FIELDS = ("gateway_ids", "gateway_id", "selection_mode", "contract", "max_attempts", "lease_timeout")
_MEMORY_FIELDS = (
    "module",
    "pinned_card_ids",
    "mindmemos_base_url",
    "mindmemos_api_key",
    "mindmemos_user_id",
    "mindmemos_app_id",
    "mindmemos_agent_id",
    "mindmemos_session_id",
    "mindmemos_project_id",
    "mindmemos_binding_id",
    "mindmemos_sync_static_cards",
    "mindmemos_allow_remote_clear",
)


class MissingInput(ValueError):
    """A saved task explicitly depends on an input unavailable in its package."""


def safe_input(path: str) -> bool:
    """Check a canonical source-relative file name before export or restoration.

    Args:
        path: A POSIX path relative to a version's input root.

    Returns:
        Whether the file is portable. The caller reserves its own root config.
    """
    if not isinstance(path, str) or not path.isprintable() or "\\" in path or ":" in path:
        return False
    path = path.casefold()
    return "/llm4ad/run/" not in f"/{path}/" and all(
        part
        and not part.endswith((".", " "))
        and not part.startswith((".env", ".events-", "~"))
        and part not in _PRIVATE_NAMES
        and not part.endswith((".pem", ".key", ".p12", ".pfx", ".ppk", ".jks", ".kdbx", ".pyc", ".pyo"))
        and not _PRIVATE_FILE.search(part)
        for part in path.split("/")
    )


def _relative(value: str, *, allow_root: bool = False, exclude: bool = False) -> str:
    """Accept benign ./ prefixes in configuration, never in archive names."""
    if not isinstance(value, str) or not value or "\\" in value or ":" in value or not value.isprintable():
        raise ValueError("Use a package-relative path")
    path = PurePosixPath(value)
    if allow_root and path == PurePosixPath("."):
        return "."
    if (
        path.is_absolute()
        or ".." in path.parts
        or not path.parts
        or len(path.parts) > 64
        or len(value.encode()) > 1024
        or any(len(part.encode()) > 255 for part in path.parts)
        or (not exclude and not safe_input(path.as_posix()))
    ):
        raise ValueError("Use a package-relative path outside private and runtime directories")
    return path.as_posix()


def _copy_config(config: dict) -> dict:
    """Bound expansion of YAML aliases while copying only JSON-compatible values."""
    remaining = 100_000
    text_budget = 8 * 1024 * 1024

    def check_text(text: str) -> None:
        nonlocal text_budget
        text_budget -= len(text.encode())
        if text_budget < 0 or "\x00" in text:
            raise ValueError("Invalid or excessive configuration text")

    def copy(value: Any, depth: int) -> Any:
        nonlocal remaining
        remaining -= 1
        if isinstance(value, str):
            check_text(value)
        if depth > 40 or remaining < 0:
            raise ValueError("Excessive configuration complexity")
        if isinstance(value, dict):
            result = {}
            for name, item in value.items():
                if type(name) not in (str, int) or str(name) in result:
                    raise ValueError("Invalid or ambiguous configuration key")
                check_text(str(name))
                result[str(name)] = copy(item, depth + 1)
            return result
        if isinstance(value, list):
            return [copy(item, depth + 1) for item in value]
        if value is None or isinstance(value, (str, int)) or isinstance(value, float) and math.isfinite(value):
            return value
        raise ValueError("Configuration parameters must be JSON values")

    return copy(config, 0)


def _clean_extras(value: Any, warnings: set[str], *, exporting: bool, key: str = "") -> None:
    """Check variable-shaped custom evaluator, sampler and adapter parameters."""
    if isinstance(value, dict):
        for name in list(value):
            field = re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name).lower().replace("-", "_").replace(" ", "_")
            if (
                _PRIVATE_KEY.search(field)
                or _PRIVATE_VALUE.search(name)
                or field in {"env", "url", "host", "proxy", "provider", "provider_model"}
                or field.endswith(("_url", "_provider", "_host"))
            ):
                if value.pop(name):
                    if not exporting:
                        raise ValueError("Credentials and private bindings are not portable")
                    warnings.add("environment")
            else:
                _clean_extras(value[name], warnings, exporting=exporting, key=field)
    elif isinstance(value, list):
        for item in value:
            _clean_extras(item, warnings, exporting=exporting, key=key)
    elif isinstance(value, str):
        if _PRIVATE_VALUE.search(value) or (key not in _TEXT_FIELDS and re.match(r"^\s*[\w+.-]+://", value)):
            raise ValueError("Credential or environment references are not portable")
        if value and (_PATH_KEY.search(key) or (key not in _TEXT_FIELDS and _PATH_LIKE.search(value))):
            _relative(value, allow_root=True)
        if value and key in ("module", "adapter"):
            filename, separator, symbol = value.partition(":")
            if separator and not symbol.isidentifier():
                raise ValueError("Invalid module reference")
            _relative(filename)


def _normalize(config: dict, *, exporting: bool = False) -> tuple[dict, set[str]]:
    """Remove platform-owned runtime and account fields before schema validation."""
    if not isinstance(config, dict):
        raise ValueError("Configuration must contain a mapping")
    result = _copy_config(config)
    warnings = set()
    result.pop("run_id", None)
    if result.pop("providers", None):
        warnings.add("environment")
    embedding = result.pop("embedding", None)
    if isinstance(embedding, dict) and any(
        embedding.get(k) for k in ("type", "model", "api_key", "base_url", "auth_token", "text_config", "code_config")
    ):
        warnings.add("environment")
    result["path_resolution"] = "config_dir"
    if exporting:
        # Only output destinations can be dropped. Never redirect a referenced input.
        for container, key in ((result, "base_dir"), (result.get("logging"), "file")):
            if isinstance(container, dict) and container.get(key):
                try:
                    _relative(container[key], allow_root=True)
                except ValueError:
                    del container[key]
                    warnings.add("environment")
    if isinstance(result.get("evolution"), dict):
        for role in _ROLES:
            result["evolution"].pop(f"{role}_provider", None)
    for role in _ROLES:
        if role not in result:
            continue
        section = result[role]
        if not isinstance(section, dict):
            raise ValueError(f"Invalid configuration section: {role}")
        section.pop("provider", None)
        section.pop("provider_model", None)
        for field in ("provider_id", "api_key", "auth_token", "base_url"):
            if section.pop(field, None):
                warnings.add("environment")
        if role in ("planner", "coder"):
            section.pop("model", None)
            if section.get("provider_name") not in ("openai", "anthropic", "openai_compatible"):
                section.pop("provider_name", None)
        if role == "evaluator" and (
            section.get("type") == "remote" or "gateway_id" in section or "gateway_ids" in section
        ):
            for field in _GATEWAY_FIELDS:
                section.pop(field, None)
            if section.get("type") == "remote":
                warnings.add("remote_gateway")
    memory = result.get("memory")
    if isinstance(memory, dict):
        if memory.get("type") not in (None, "local_yaml") or memory.get("retrieval_mode") == "manual":
            warnings.add("memory_reset")
        defaults = {"mindmemos_app_id": "llm4ad", "mindmemos_agent_id": "planner"}
        for field in _MEMORY_FIELDS:
            removed = memory.pop(field, None)
            if removed and removed != defaults.get(field):
                warnings.add("memory_reset")
        if memory.get("type") != "local_yaml":
            memory.pop("type", None)
        if memory.get("retrieval_mode") == "manual":
            memory["retrieval_mode"] = "auto"
    vcs = result.get("version_control")
    if isinstance(vcs, dict) and vcs.pop("remote_url", None):
        warnings.add("environment")
    _clean_extras(result, warnings, exporting=exporting)
    result["providers"] = []
    for role in _ROLES:
        if isinstance(result.get(role), dict):
            mock = config[role].get("provider") == "mock"
            result[role].update(provider="mock" if mock else "default", provider_model="")
    if result.get("evaluator", {}).get("type") == "remote":
        result["evaluator"]["gateway_id"] = None
    return result, warnings


def _source(root: Path, value: str, *, allow_root: bool = False) -> Path:
    """Resolve an input without following a symlink, including in a draft."""
    path = root
    for part in PurePosixPath(_relative(value, allow_root=allow_root)).parts:
        path /= part
        if path.is_symlink():
            raise ValueError("Configuration references cannot follow links")
    return path


def _has_data(directory: Path, recursive: bool) -> bool:
    """Check directory-mode inputs without opening data files or following links."""
    found = False
    for path in directory.rglob("*") if recursive else directory.iterdir():
        if path.is_symlink():
            raise ValueError("Dataset directories cannot contain links")
        if path.is_file():
            found = True
    return found


def _check_inputs(root: Path, config: dict, parsed: AppConfig, *, draft: bool) -> bool:
    """Check every reference, relaxing only availability for unfinished drafts."""
    complete = True

    def require(present: bool, message: str) -> None:
        nonlocal complete
        if not present:
            if not draft:
                raise MissingInput(message)
            complete = False

    if root.is_symlink():
        raise ValueError("Input directories cannot be links")
    local = parsed.version_control.local_path
    candidate = _source(root, local) if local else None
    require(
        parsed.version_control.enabled and candidate is not None and candidate.is_dir(),
        "version_control must enable an included candidate directory",
    )
    for value in parsed.workspace.subdirs.values():
        _relative(value)
    analyzer = parsed.repo_analyzer or {}
    for field in ("include", "exclude"):
        patterns = analyzer.get(field, [])
        if not isinstance(patterns, list):
            raise ValueError("Repository patterns must be a list")
        for pattern in patterns:
            _relative(pattern, exclude=field == "exclude")
    seed = config["evolution"].get("seed_path")
    if seed:
        require(_source(root, seed).is_file(), "Evolution seed file is missing")
    evaluator = parsed.evaluator
    if evaluator.type in ("custom", "solver"):
        module = evaluator.module if evaluator.type == "custom" else evaluator.adapter
        if module:
            filename, _, symbol = module.partition(":")
            if not symbol.isidentifier() or not filename.endswith(".py"):
                raise ValueError("Use an included evaluator module such as evaluator.py:Evaluator")
            require(_source(root, filename).is_file(), "Evaluator file is missing")
        else:
            require(False, "Evaluator module is missing")
        if evaluator.type == "solver" and candidate is not None:
            require(_source(candidate, evaluator.candidate_file).is_file(), "Solver candidate file is missing")
    if evaluator.type == "executable":
        # A build script may produce this file after a user starts the task.
        _relative(evaluator.executable)
    if evaluator.type == "remote":
        for pattern in evaluator.candidate_paths:
            _relative(pattern)

    # AppConfig materializes an empty files dataset when the YAML omits it.
    # Only explicitly configured local datasets need to exist in the package.
    if "dataset" not in config["evaluator"]:
        return complete
    dataset = evaluator.dataset
    files = [_source(root, value) for value in dataset.files or []]
    directory = _source(root, dataset.path, allow_root=True) if dataset.path else root
    pattern = _relative(dataset.pattern) if dataset.pattern else None
    if evaluator.type == "remote":
        return complete
    if dataset.mode == "files":
        # Older task editors persisted the default DatasetConfig for evaluators
        # that do not use external data. Keep that representation on round trips.
        if not files and not dataset.path and not pattern:
            return complete
        require(
            bool(files) and all(path.is_file() for path in files),
            "Configured dataset files are missing from the package",
        )
    elif dataset.mode == "directory":
        require(bool(dataset.path) and directory.is_dir(), "Configured dataset directory is missing from the package")
        if dataset.path and directory.is_dir():
            require(_has_data(directory, dataset.recursive), "Configured dataset directory has no files")
    elif dataset.mode == "glob":
        found = False
        if pattern and directory.is_dir():
            for path in directory.glob(pattern):
                if not _source(root, path.relative_to(root).as_posix()).is_file():
                    raise ValueError("Dataset pattern must match files, not directories")
                found = True
        require(found, "Dataset pattern does not match any packaged files")
    return complete


def unbound_config(root: Path, config: dict, *, draft: bool = False) -> tuple[dict, set[str]]:
    """Validate a legacy package or archive before resolving receiving-account models.

    Args:
        root: Root containing the saved task inputs.
        config: Decoded YAML, with no automatic environment expansion.
        draft: Allow unfinished components and missing inputs.

    Returns:
        A fresh editable settings dictionary and any applicable warning codes.
    """
    result, warnings = _normalize(config)
    if draft and "project_name" not in result:
        warnings.add("incomplete")
        result["project_name"] = "llm4ad"
    name = result.get("project_name")
    if not isinstance(name, str) or not name.strip() or len(name) > 255:
        raise ValueError("project_name must contain 1 to 255 characters")
    if "/" in name or "\\" in name or name in (".", "..") or re.match(r"^[a-zA-Z]:", name):
        raise ValueError("project_name cannot be a path")
    for section in (*_ROLES, "evolution", "version_control"):
        if draft and section not in result:
            warnings.add("incomplete")
            result[section] = {}
        if not isinstance(result.get(section), dict):
            raise ValueError(f"Missing configuration section: {section}")
    if draft:
        for role in _ROLES:
            result[role].setdefault("provider", "default")
            result[role].setdefault("provider_model", "")
        result["evolution"].setdefault("type", "dyca")
        result["coder"].setdefault("type", "custom")
        if "executable" not in result["evaluator"]:
            result["evaluator"].setdefault("type", "custom")
    parsed = AppConfig.from_dict(result)
    if not _check_inputs(root, result, parsed, draft=draft):
        warnings.add("incomplete")
    return result, warnings


def _model_name(value: str) -> bool:
    """Only publish a single model label, never a URL, token or account ID."""
    return (
        isinstance(value, str)
        and 0 < len(value) <= 255
        and bool(re.fullmatch(r"[\w][\w./:+ -]*", value))
        and not _PRIVATE_VALUE.search(value)
        and not re.match(r"(?i)(?:localhost\b|(?:\d{1,3}\.){3}\d{1,3}\b|[^/]+:\d+/)", value)
        and not re.search(r":/|\.\.|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32}", value)
    )


def _providers(db: Session, owner_id: uuid.UUID):
    """Read the same provider scope as task execution, excluding encrypted columns."""
    provider = models.LLMProvider
    return db.exec(
        select(provider.id, provider.type, provider.model).where(
            or_(provider.user_id == owner_id, provider.is_builtin.is_(True) & provider.visible_to_all.is_(True))
        )
        # Prefer a private match on the destination account, then a public
        # built-in. UUID order resolves ties independently of insertion order.
        .order_by(provider.is_builtin, provider.id)
    ).all()


def _named_provider(config: dict, name: str) -> tuple[str, str]:
    """Extract only public model metadata from a legacy CLI provider alias."""
    entries = config.get("providers")
    if isinstance(entries, list):
        matches = [p for p in entries if isinstance(p, dict) and p.get("name") == name]
        if len(matches) == 1:
            kind, model = matches[0].get("type"), matches[0].get("model", "")
            if kind in tuple(models.ProviderType) and isinstance(model, str):
                return kind, model
    return "unknown", ""


def export_config(db: Session, task: models.Task) -> tuple[dict, dict]:
    """Detach a saved configuration from its account and runtime.

    Args:
        db: Source session. No defaults are created or credentials loaded.
        task: Authorized saved version, including versions that never ran.

    Returns:
        Portable configuration and model hints keyed by planner, coder and evaluator.
    """
    with db.no_autoflush:
        original = task.input_args or {}
        config, warnings = _normalize(original, exporting=True)
        config.setdefault("project_name", task.name)
        hints: dict = {code: True for code in warnings if code != "remote_gateway"}
        available = None
        for role in _ROLES:
            source = original.get(role) or {}
            provider = source.get("provider") or "default"
            if provider in ("default", "mock"):
                hints[role] = {"type": "mock", "model": "mock"} if provider == "mock" else {"type": "default"}
                continue
            try:
                provider_id = uuid.UUID(str(provider))
            except ValueError:
                kind, names = _named_provider(original, provider)
            else:
                if available is None:
                    owner = db.exec(select(models.Project.user_id).where(models.Project.id == task.project_id)).first()
                    available = {p: (t.value, m) for p, t, m in _providers(db, owner)} if owner else {}
                kind, names = available.get(provider_id, ("unknown", ""))
            model = source.get("provider_model") or ""
            if not model and ";" not in names:
                model = names.strip()
            hints[role] = {"type": kind}
            if _model_name(model):
                hints[role]["model"] = model
        return config, hints


def import_config(
    db: Session, user: models.User, config: dict, bindings: dict, root: Path, *, draft: bool = False
) -> tuple[dict, list[str]]:
    """Validate saved inputs and resolve only accessible receiving-account bindings.

    Args:
        db: Receiving session, used only for provider metadata reads.
        user: Account receiving the new copies.
        config: Separate portable settings mapping.
        bindings: Model hints from export, never source provider identifiers.
        root: Directory containing the canonical input files.
        draft: Permit an incomplete unstarted version to be edited after import.

    Returns:
        Safe task input arguments and deduplicated preview warnings.

    Raises:
        ValueError: If settings, file references or binding hints are invalid.
    """
    result, warnings = unbound_config(root, config, draft=draft)
    if not isinstance(bindings, dict) or bindings.keys() - {*_ROLES, "memory_reset", "environment"}:
        raise ValueError("Invalid model binding hints")
    for code in ("memory_reset", "environment"):
        if not isinstance(bindings.get(code, False), bool):
            raise ValueError("Invalid binding notice")
        if bindings.get(code):
            warnings.add(code)
    available = None
    for role in _ROLES:
        section = result[role]
        source = config.get(role) or {}
        hint = bindings.get(role, {})
        if not isinstance(hint, dict) or hint.keys() - {"model", "type"}:
            raise ValueError("Invalid model binding hint")
        kind = hint.get("type")
        model = hint.get("model")
        if kind is not None and (not isinstance(kind, str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", kind)):
            raise ValueError("Invalid model provider type")
        if model is not None and not _model_name(model):
            raise ValueError("Invalid model binding hint")
        if kind == "mock" or (not hint and section.get("provider") == "mock"):
            section["provider"] = "mock"
            continue
        section["provider"] = "default"
        if kind == "default" or (not hint and source.get("provider") in (None, "", "default")):
            continue
        if kind in tuple(models.ProviderType) and model:
            if available is None:
                with db.no_autoflush:
                    available = _providers(db, user.id)
            for provider_id, provider_type, models_list in available:
                if provider_type.value == kind and model in (name.strip() for name in models_list.split(";")):
                    section.update(provider=str(provider_id), provider_model=model)
                    break
        if section["provider"] == "default":
            warnings.add("model_default")
    return result, sorted(warnings)
