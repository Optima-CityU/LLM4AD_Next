"""Verify portable experiment parameters without invoking any uploaded component."""

import json
import uuid
from copy import deepcopy
from pathlib import Path

import pytest
import yaml
from llm4ad.config import AppConfig
from sqlalchemy import event
from sqlmodel import Session, SQLModel, create_engine

from app import models
from app.schemas.task import generate_default_input_args
from app.services.evolution_archive_config import export_config, import_config, safe_input
from app.services.project_package_service import _read_config

_APPLICATIONS = Path(__file__).resolve().parents[4] / "examples" / "applications"


@pytest.fixture
def accounts():
    """Keep two owners, task inputs and provider rows entirely inside SQLite."""
    engine = create_engine("sqlite://")
    tables = (models.User, models.Project, models.Task, models.LLMProvider)
    SQLModel.metadata.create_all(engine, tables=[model.__table__ for model in tables])
    with Session(engine) as db:
        owner = models.User(email="source@example.org", hashed_password="unused")
        receiver = models.User(email="destination@example.org", hashed_password="unused")
        project = models.Project(name="Original", user_id=owner.id)
        db.add_all([owner, receiver, project])
        db.flush()
        yield db, project, receiver
    engine.dispose()


@pytest.fixture
def settings(tmp_path):
    """Build independent inputs with no root config and never import the evaluator."""
    (tmp_path / "algorithm").mkdir()
    (tmp_path / "algorithm" / "main.py").write_text("raise AssertionError('never run')\n")
    (tmp_path / "eval.py").write_text("raise AssertionError('never import')\n")
    return {
        "project_name": "Route 4",
        "background": "Minimize the cost",
        "planner": {"type": "llm_evolution", "samplers": [{"name": "init_sampler", "config": {"max_tokens": 8192}}]},
        "coder": {"type": "custom", "context_max_tokens": 16384},
        "evaluator": {"type": "custom", "module": "eval.py:Score"},
        "evolution": {"type": "island_ga", "max_generations": 8},
        "version_control": {"enabled": True, "local_path": "./algorithm"},
    }


def _provider(number, owner, *, kind="openai", names="vendor/model", builtin=False, visible=False):
    """Create deterministic competing model records with private credentials."""
    return models.LLMProvider(
        id=uuid.UUID(int=number),
        name=f"private-name-{number}",
        user_id=owner,
        type=models.ProviderType(kind),
        model=names,
        base_url="https://private.example.org/v1",
        api_key="never-visible",
        auth_token="inaccessible",
        is_builtin=builtin,
        visible_to_all=visible,
    )


def test_round_trip_binds_only_exact_accessible_models_without_writes(accounts, settings, tmp_path):
    """Owner models win ties, public built-ins are allowed, other users are excluded."""
    db, project, receiver = accounts
    first = _provider(40, project.user_id, names="old ; vendor/model ; other")
    second = _provider(41, project.user_id, kind="anthropic", names="public-model")
    third = _provider(42, project.user_id, names="removed")
    match = _provider(7, receiver.id, names="wrong-prefix; vendor/model ; last")
    public = _provider(6, None, kind="anthropic", names="public-model", builtin=True, visible=True)
    db.add_all(
        [
            first,
            second,
            third,
            public,
            match,
            _provider(1, uuid.uuid4(), names="removed", visible=True),
            _provider(2, None, names="removed", builtin=True),
            _provider(3, receiver.id, kind="anthropic", names="removed"),
            _provider(4, None, builtin=True, visible=True),
            _provider(5, receiver.id, names="vendor/model-extra;removed-v2"),
            _provider(8, receiver.id),
        ]
    )
    settings["planner"].update(provider=str(first.id), provider_model="vendor/model")
    settings["coder"].update(provider=str(second.id), provider_model="public-model")
    settings["evaluator"].update(provider=str(third.id), provider_model="removed")
    task = models.Task(name="Original", project_id=project.id, input_args=deepcopy(settings))
    db.add(task)
    db.flush()
    pending = models.User(email="pending@example.org", hashed_password="unused")
    db.add(pending)
    statements = []
    event.listen(db.get_bind(), "before_cursor_execute", lambda *args: statements.append(args[2]))

    exported, hints = export_config(db, task)
    assert hints == {
        "planner": {"type": "openai", "model": "vendor/model"},
        "coder": {"type": "anthropic", "model": "public-model"},
        "evaluator": {"type": "openai", "model": "removed"},
    }
    serialized = json.dumps([exported, hints])
    assert not any(
        text in serialized
        for text in (
            "private",
            "never-visible",
            "inaccessible",
            str(first.id),
            str(project.id),
            str(project.user_id),
            str(task.id),
        )
    )
    snapshot = deepcopy((exported, hints))
    result, warnings = import_config(db, receiver, exported, hints, tmp_path)
    assert result["planner"]["provider"] == str(match.id)
    assert result["planner"]["provider_model"] == "vendor/model"
    assert result["coder"]["provider"] == str(public.id)
    assert result["coder"]["provider_model"] == "public-model"
    assert result["evaluator"]["provider"] == "default" and result["evaluator"]["provider_model"] == ""
    assert warnings == ["model_default"]
    assert result["providers"] == []
    assert result["planner"]["samplers"] == settings["planner"]["samplers"]
    assert result["version_control"] == settings["version_control"]
    assert result["coder"]["context_max_tokens"] == 16384
    assert (result, warnings) == import_config(db, receiver, exported, hints, tmp_path)
    assert (exported, hints) == snapshot and task.input_args == settings
    assert list(db.new) == [pending] and not db.dirty and db.in_transaction()
    assert statements and all(stmt.startswith("SELECT") for stmt in statements)
    assert all(field not in " ".join(statements) for field in ("api_key", "auth_token", "base_url"))


def test_hidden_source_models_are_not_read_or_used_for_binding(accounts, settings, tmp_path):
    """A foreign provider ID in editable input_args must not reveal its type or model."""
    db, project, receiver = accounts
    private = _provider(1, receiver.id, names="private-model")
    db.add(private)
    db.flush()
    settings["planner"].update(provider=str(private.id))
    task = models.Task(name="Original", project_id=project.id, input_args=settings)
    config, hints = export_config(db, task)
    assert hints["planner"] == {"type": "unknown"}
    result, warnings = import_config(db, receiver, config, hints, tmp_path)
    assert result["planner"]["provider"] == "default"
    assert warnings == ["model_default"]


def test_saved_named_provider_exports_only_model_and_type(accounts, settings, tmp_path):
    """Offline configs may have a named provider instead of a database selection."""
    db, project, receiver = accounts
    selected = _provider(4, receiver.id)
    db.add(selected)
    db.flush()
    settings["providers"] = [
        {"name": "private-alias", "type": "openai", "model": "vendor/model", "api_key": "private-key"},
    ]
    settings["planner"]["provider"] = "private-alias"
    exported, hints = export_config(db, models.Task(name="Task", project_id=project.id, input_args=settings))
    assert "private" not in json.dumps((exported, hints))
    assert hints["planner"] == {"type": "openai", "model": "vendor/model"}
    result, warnings = import_config(db, receiver, exported, hints, tmp_path)
    assert result["planner"]["provider"] == str(selected.id)
    assert "model_default" not in warnings


def test_export_sanitizes_nested_unbound_options_and_host_output_dirs(accounts, settings, tmp_path):
    """An original install's output locations and secrets cannot make the trip."""
    db, project, receiver = accounts
    settings["base_dir"] = "/private/runs"
    settings["logging"] = {"level": "INFO", "file": "/private/path/task.log"}
    settings["coder"]["provider_name"] = "private-name"
    settings["evaluator"]["parameters"] = {
        "region": "east",
        "count": 7,
        "max_tokens": 2048,
        "options": [{"api_key": "private-key", "baseURL": "https://private.local", "scale": 0.25}],
    }
    exported, hints = export_config(db, models.Task(name="Task", project_id=project.id, input_args=settings))
    assert "private" not in json.dumps((exported, hints))
    result, warnings = import_config(db, receiver, exported, hints, tmp_path)
    assert warnings == ["environment"]
    assert result["logging"]["level"] == "INFO"
    assert result["evaluator"]["parameters"] == {
        "region": "east",
        "count": 7,
        "max_tokens": 2048,
        "options": [{"scale": 0.25}],
    }
    with pytest.raises(ValueError):
        import_config(db, receiver, {**exported, "base_dir": "/private/path"}, hints, tmp_path, draft=True)


def test_mock_and_default_do_not_read_or_initialize_account_settings(accounts, settings, tmp_path):
    """Virtual providers use the same empty-suffix representation as execution."""
    db, project, receiver = accounts
    settings["planner"].update(provider="mock", provider_model="stale")
    settings["coder"].update(provider="default", provider_model="stale")
    task = models.Task(name="Mock", project_id=project.id, input_args=settings)
    statements = []
    event.listen(db.get_bind(), "before_cursor_execute", lambda *args: statements.append(args[2]))
    config, hints = export_config(db, task)
    assert hints["planner"] == {"type": "mock", "model": "mock"}
    assert hints["coder"] == {"type": "default"}
    result, warnings = import_config(db, receiver, config, hints, tmp_path)
    assert result["planner"]["provider"] == "mock"
    assert result["coder"]["provider"] == result["evaluator"]["provider"] == "default"
    assert all(result[role]["provider_model"] == "" for role in ("planner", "coder", "evaluator"))
    assert not warnings and not statements


@pytest.mark.parametrize("files", [None, []])
def test_saved_empty_dataset_round_trips_without_external_files(accounts, settings, tmp_path, files):
    """Saving the default evaluator must not invent a data file requirement."""
    db, project, receiver = accounts
    dataset = AppConfig.from_dict(settings).evaluator.dataset.model_dump()
    dataset["files"] = files
    settings["evaluator"]["dataset"] = dataset
    task = models.Task(name="No dataset", project_id=project.id, input_args=settings)
    config, hints = export_config(db, task)
    restored, warnings = import_config(db, receiver, config, hints, tmp_path)
    assert restored["evaluator"]["dataset"] == dataset
    assert "incomplete" not in warnings


def test_explicit_foreign_provider_ids_never_override_hints(accounts, settings, tmp_path):
    """An untrusted config with a receiving-account ID cannot authorize a binding."""
    db, _, receiver = accounts
    settings["planner"].update(provider=str(uuid.uuid4()), provider_model="vendor/model")
    result, warnings = import_config(db, receiver, settings, {}, tmp_path)
    assert result["planner"]["provider"] == "default"
    assert result["planner"]["provider_model"] == ""
    assert warnings == ["model_default"]


@pytest.mark.parametrize(
    "hints",
    [
        {"planner": {"provider_id": "old-binding"}},
        {"coder": {"type": "https://private.example.org"}},
        {"evaluator": {"type": "openai", "model": "localhost:8080/model"}},
        {"planner": {"type": "openai", "model": "10.0.0.1/llm"}},
        {"environment": "false"},
        {"memory_reset": 1},
        {"owner": "prior-owner"},
    ],
)
def test_invalid_binding_metadata_is_rejected(accounts, settings, tmp_path, hints):
    """Binding metadata is subject to validation before it reaches preview."""
    db, _, receiver = accounts
    with pytest.raises(ValueError):
        import_config(db, receiver, settings, hints, tmp_path, draft=True)


def test_remote_memory_and_runtime_fields_are_detached_both_ways(accounts, settings, tmp_path):
    """Retain portable tuning while removing remote contracts, pins and identities."""
    db, project, receiver = accounts
    settings["providers"] = [{"model": "old", "api_key": "private-credential"}]
    settings["run_id"] = "private-run"
    settings["embedding"] = {"code_config": {"api_key": "private-auth"}, "model": "private-embedding"}
    settings["evaluator"] = {
        "type": "remote",
        "contract": {"evaluator_id": "private-service", "data_version": "private-corpus"},
        "gateway_id": "private-instance",
        "gateway_ids": ["private-instance"],
        "selection_mode": "selected",
        "candidate_paths": ["**/*.py"],
        "parameters": {"case": "medium", "precision": 0.025, "max_tokens": 2048},
    }
    settings["memory"] = {
        "enabled": True,
        "type": "mindmemos_cloud",
        "retrieval_mode": "manual",
        "module": "private-memory",
        "pinned_card_ids": ["private-note"],
        "mindmemos_user_id": "private-user",
        "mindmemos_project_id": "private-project",
        "mindmemos_app_id": "private-app",
        "mindmemos_agent_id": "private-agent",
        "mindmemos_session_id": "private-session",
        "mindmemos_base_url": "https://private.example.org",
        "mindmemos_api_key": "private-access",
        "mindmemos_allow_remote_clear": True,
        "mindmemos_sync_static_cards": True,
        "auto_extraction": {"enabled": True, "max_cards_per_generation": 3},
    }
    settings["version_control"]["remote_url"] = "https://private.example.org/repo"
    task = models.Task(name="Remote", project_id=project.id, input_args=deepcopy(settings))
    exported, hints = export_config(db, task)
    assert "private" not in json.dumps([exported, hints])
    assert task.input_args == settings
    for config, bindings in ((exported, hints), (settings, {})):
        result, warnings = import_config(db, receiver, config, bindings, tmp_path)
        assert set(warnings) == {"environment", "memory_reset", "remote_gateway"}
        assert "private" not in json.dumps(result)
        assert "embedding" not in result and "run_id" not in result
        target = result["evaluator"]
        assert target["gateway_id"] is None and "contract" not in target and "gateway_ids" not in target
        assert target["candidate_paths"] == ["**/*.py"] and target["parameters"] == settings["evaluator"]["parameters"]
        assert result["memory"]["retrieval_mode"] == "auto" and "pinned_card_ids" not in result["memory"]
        assert result["memory"]["auto_extraction"] == settings["memory"]["auto_extraction"]
        assert "mindmemos_allow_remote_clear" not in result["memory"]
        assert "mindmemos_sync_static_cards" not in result["memory"]


def test_draft_can_be_empty_or_partially_configured(accounts, settings, tmp_path):
    """Keep incomplete drafts editable, without executing or filling in a missing file."""
    db, project, receiver = accounts
    settings["evaluator"]["dataset"] = {"mode": "files", "files": ["absent.json"]}
    for original in ({}, generate_default_input_args(), settings):
        task = models.Task(name="Draft", project_id=project.id, input_args=original)
        config, hints = export_config(db, task)
        result, warnings = import_config(db, receiver, config, hints, tmp_path, draft=True)
        assert warnings == ["incomplete"]
        assert result["project_name"] == original.get("project_name", "Draft")
        assert AppConfig.from_dict(result).evaluator.type == "custom"
        with pytest.raises(ValueError):
            import_config(db, receiver, config, hints, tmp_path)
    assert not (tmp_path / "absent.json").exists()


@pytest.mark.parametrize(
    "path",
    [
        ".git/HEAD",
        "src/.Git/hooks/pre-commit",
        ".gitmodules",
        ".git-credentials",
        "nested/.env",
        ".env.local",
        "src/.env.production",
        "data/.aws/config",
        "nested/.ssh/id_dsa",
        ".npmrc",
        ".pypirc",
        ".netrc",
        ".llm4ad/settings.yaml",
        "nested/.app_config.json",
        ".events.jsonl",
        ".events-1234.jsonl",
        ".final_state.json",
        "llm4ad/run/logs/log.txt",
        "memory/pinned_memory.json",
        ".evaluation-outbox/data",
        "offline-git/objects",
        "cert.PEM",
        "src/secrets.toml",
        "data/credentials.json",
        "config/private.key",
        "key.p12",
        "id_ed25519",
        "node_modules/extra.js",
        "src/__pycache__/eval.pyc",
        "../dir/name",
        "/absolute",
        "d:/volume",
        "dir\\file",
        "src/a:stream",
        "file\x00key",
        "dir//entry",
        "a/./nested",
        "a/.git./config",
        "archive/../data",
    ],
)
def test_source_filter_blocks_private_and_runtime_files(path):
    """No runtime, local credentials, Git state or escaping paths are task inputs."""
    assert not safe_input(path)


@pytest.mark.parametrize(
    "path",
    [
        "source/config.yaml",
        "config.yaml",
        ".keep",
        "src/.gitignore",
        "input/数据 2.csv",
        "README.md",
        "algorithm/utils.py",
        "algorithm/requirements.txt",
        "config/tokenizer.json",
        "source/myllm4ad/run/math.txt",
    ],
)
def test_source_filter_keeps_normal_inputs(path):
    """The archive writer separately reserves the root config and folder placeholders."""
    assert safe_input(path)


@pytest.mark.parametrize(
    "section, field, value",
    [
        ("version_control", "local_path", "../algorithm"),
        ("version_control", "local_path", "source/.git"),
        ("evaluator", "module", "../eval.py:Score"),
        ("evaluator", "module", "/tmp/example.py:Score"),
        ("evaluator", "module", "D:/eval.py:Score"),
        ("evaluator", "module", "eval.py:Score:extra"),
        ("evaluator", "dataset", {"mode": "glob", "path": ".", "pattern": "../*.csv"}),
        ("evaluator", "dataset", {"mode": "glob", "path": "/incoming", "pattern": "*.csv"}),
        ("evaluator", "dataset", {"mode": "directory", "path": "./", "files": ["..\\input.txt"]}),
        ("evaluator", "dataset", {"mode": "files", "files": [], "pattern": "../*.json"}),
        ("evaluator", "candidate_paths", ["**/*.py", "../*.json"]),
        ("evaluator", "parameters", {"data_path": "/private/data"}),
        ("evaluator", "parameters", {"resource": "../private/data"}),
        ("evaluator", "parameters", {"resource": "nested/../../private/data"}),
        ("evaluator", "adapter", "../solver.py:Instance"),
        ("evaluator", "adapter", "C:/solver.py:Instance"),
        ("evaluator", "candidate_file", "~/.ssh/id_rsa"),
        ("evaluator", "executable", "/bin/task"),
        ("evolution", "seed_path", "../../seeds.json"),
        ("logging", "file", "data/../../task.log"),
        ("workspace", "subdirs", {"logs": "/tmp/logs"}),
        ("repo_analyzer", "include", ["../../**"]),
        ("repo_analyzer", "exclude", ["C:/secret"]),
        ("memory", "auto_extraction", {"module": "../extract.py:Extractor"}),
        ("coder", "binary_path", "/usr/bin/special"),
        ("planner", "samplers", [{"name": "test", "config": {"input_file": "secrets.json"}}]),
    ],
)
def test_unsafe_references_are_never_reclassified_as_incomplete(accounts, settings, tmp_path, section, field, value):
    """An incomplete draft must still pass all lexical checks, even on dormant settings."""
    db, _, receiver = accounts
    settings.setdefault(section, {})[field] = value
    (tmp_path / "eval.py").unlink()
    with pytest.raises(ValueError):
        import_config(db, receiver, settings, {}, tmp_path, draft=True)


@pytest.mark.parametrize(
    "values",
    [
        {"apiKey": "untrusted"},
        {"headers": {"Authorization": "Bearer untrusted"}},
        {"secret_ref": "previous"},
        {"launch": "env://OLD_TOKEN"},
        {"credential": "provider#old"},
        {"alternate": ["${USER_TOKEN}"]},
        {"opaque": "Bearer abcdefghijk"},
        {"server": "https://private.example.org/v1"},
        {"client": {"access_token": "legacy"}},
        {"token_ref": "other-user"},
        {"key_env": "OPENAI_API_KEY"},
        {"api_key_ref": "provider:key"},
        {"extra": "https://name:password@example.org/svc"},
    ],
)
def test_opaque_credentials_rejected(accounts, settings, tmp_path, values):
    """Custom evaluator extras are passed to constructors, so check arbitrary nesting."""
    db, _, receiver = accounts
    settings["evaluator"]["parameters"] = values
    with pytest.raises(ValueError):
        import_config(db, receiver, settings, {}, tmp_path)


def test_import_preserves_benign_text_semantics(accounts, settings, tmp_path):
    """Common technical prose and token limits are not authorization headers."""
    db, _, receiver = accounts
    settings["project_name"] = "Secret"
    settings["background"] = "https://example.org/reference describes the basic implementation."
    settings["coder"]["prompt_template"] = "Return code whose context fits a 4096-token budget."
    settings["memory"] = {"enabled": True, "type": "local_yaml", "persist": False}
    settings["evaluator"]["parameters"] = {"pattern": r"\d+\w*"}
    result, warnings = import_config(db, receiver, settings, {}, tmp_path)
    assert result["project_name"] == settings["project_name"]
    assert result["background"] == settings["background"] and not warnings
    assert result["memory"] == settings["memory"]
    assert result["evaluator"]["parameters"] == settings["evaluator"]["parameters"]


@pytest.mark.parametrize("missing", [None, {}, {"module": ""}])
def test_draft_missing_evaluator_becomes_an_editable_stub(accounts, settings, tmp_path, missing):
    """Incomplete drafts retain the remainder of the saved configuration."""
    db, _, receiver = accounts
    if missing is None:
        settings.pop("evaluator")
    else:
        settings["evaluator"] = missing
    result, warnings = import_config(db, receiver, settings, {}, tmp_path, draft=True)
    assert warnings == ["incomplete"]
    assert result["evaluator"]["type"] == "custom" and result["evaluator"]["provider"] == "default"
    assert result["evolution"] == settings["evolution"]
    assert AppConfig.from_dict(result).evaluator.module == ""


@pytest.mark.parametrize("mode", ["directory", "glob"])
def test_dataset_discovery_rejects_linked_entries(accounts, settings, tmp_path, mode):
    """A linked dataset cannot be accepted even if its lexical path appears local."""
    db, _, receiver = accounts
    (tmp_path / "cases").mkdir()
    (tmp_path / "cases" / "link.csv").symlink_to(tmp_path / "eval.py")
    settings["evaluator"]["dataset"] = {"mode": mode, "path": "cases", "pattern": "*.csv"}
    with pytest.raises(ValueError, match="links"):
        import_config(db, receiver, settings, {}, tmp_path, draft=True)


def test_templates_round_trip_without_a_config_file_or_loading_code(accounts):
    """Include the secondary explicit application config outside template discovery."""
    db, project, receiver = accounts
    seen = set()
    for path in sorted(_APPLICATIONS.rglob("*config*.yaml")):
        root = _APPLICATIONS / path.relative_to(_APPLICATIONS).parts[0]
        settings = yaml.safe_load(path.read_bytes())
        saved, hints = export_config(db, models.Task(name="Template", project_id=project.id, input_args=settings))
        result, _ = import_config(db, receiver, saved, hints, root)
        seen.add(result["evaluator"]["type"])
        assert result["project_name"] == settings["project_name"]
        assert result["version_control"]["local_path"] == settings["version_control"]["local_path"]
        assert result["evaluator"].get("dataset") == settings["evaluator"].get("dataset")
        assert result["providers"] == []
        assert "api_key" not in json.dumps(result) and "base_url" not in json.dumps(result)
    assert {"solver", "custom", "executable", "remote"}.issubset(seen)


def test_references_to_symlinks_rejected_even_for_drafts(accounts, settings, tmp_path):
    """Lexically valid paths do not authorize a linked file or parent."""
    db, _, receiver = accounts
    (tmp_path / "cases").symlink_to(tmp_path / "algorithm", target_is_directory=True)
    settings["evaluator"]["dataset"] = {"mode": "files", "files": ["cases/main.py"]}
    with pytest.raises(ValueError, match="links"):
        import_config(db, receiver, settings, {}, tmp_path, draft=True)


def test_no_secret_leak_through_a_model_hint(accounts, settings, tmp_path):
    """The model label is displayed in previews, never trust it as arbitrary text."""
    db, project, receiver = accounts
    for value in ("https://private.example.org", "sk-mocksensitive", "secret://name", str(project.user_id)):
        settings["coder"].update(provider=str(uuid.uuid4()), provider_model=value)
        saved, hints = export_config(db, models.Task(name="Task", project_id=project.id, input_args=settings))
        assert value not in json.dumps([saved, hints])
        with pytest.raises(ValueError):
            import_config(db, receiver, saved, {"coder": {"type": "openai", "model": value}}, tmp_path)


def test_legacy_and_archive_keep_the_same_glob_base_and_executable_semantics(accounts, settings, tmp_path):
    """A generated executable need not exist until build, unlike declared data files."""
    db, project, receiver = accounts
    (tmp_path / "data" / "case1").mkdir(parents=True)
    (tmp_path / "data" / "case1" / "sample.csv").write_bytes(b"example")
    settings["evaluator"] = {
        "type": "executable",
        "executable": "build/solver",
        "metric_patterns": [{"name": "total", "pattern": r"score=(\d+)"}],
        "command": "{executable} {data_file}",
        "dataset": {"mode": "glob", "path": "./data", "pattern": "**/*.csv"},
    }
    exported, hints = export_config(db, models.Task(name="Task", project_id=project.id, input_args=settings))
    result, warnings = import_config(db, receiver, exported, hints, tmp_path)
    assert not warnings
    assert _read_config(tmp_path, contents=yaml.safe_dump(settings).encode()) == result
    assert result["evaluator"]["dataset"] == settings["evaluator"]["dataset"]
    assert result["evaluator"]["command"] == settings["evaluator"]["command"]
    exported["evaluator"]["dataset"]["pattern"] = "*"
    with pytest.raises(ValueError, match="directories"):
        import_config(db, receiver, exported, hints, tmp_path, draft=True)


def test_solver_candidate_relative_to_algorithm_and_adapter_relative_to_task(accounts, settings, tmp_path):
    """Missing solver files must fail strict import rather than being loaded by name."""
    db, _, receiver = accounts
    settings["evaluator"] = {
        "type": "solver",
        "adapter": "eval.py:TaskAdapter",
        "candidate_file": "main.py",
        "metrics": [{"name": "value"}],
        "adapter_config": {"capacity": 125},
    }
    result, warnings = import_config(db, receiver, settings, {}, tmp_path)
    assert result["evaluator"]["adapter_config"] == {"capacity": 125} and not warnings
    (tmp_path / "algorithm/main.py").unlink()
    with pytest.raises(ValueError, match="candidate"):
        import_config(db, receiver, settings, {}, tmp_path)
    assert import_config(db, receiver, settings, {}, tmp_path, draft=True)[1] == ["incomplete"]


@pytest.mark.parametrize(
    "bad",
    [float("nan"), float("inf"), object(), {1: 2, "1": 3}, {"bad\x00field": 1}, "bad\x00value", "bad\ud800value"],
)
def test_non_json_configuration_rejected(accounts, settings, tmp_path, bad):
    """Reject incompatible scalar values and collisions before persistence."""
    db, _, receiver = accounts
    settings["evaluator"]["parameters"] = {"custom": bad}
    with pytest.raises(ValueError):
        import_config(db, receiver, settings, {}, tmp_path, draft=True)


def _templates():
    """Read the public template configurations as the template service saves them."""
    for path in sorted(_APPLICATIONS.rglob("*config.yaml")):
        config = yaml.safe_load(path.read_bytes())
        config["providers"] = []
        for role in ("planner", "coder", "evaluator"):
            section = config.setdefault(role, {})
            if section.get("provider") != "mock":
                section.update(provider="default", provider_model="")
        yield _APPLICATIONS / path.relative_to(_APPLICATIONS).parts[0], config


def test_legacy_templates_allow_omitted_datasets():
    """Check every bundled template without running its evaluator or build script."""
    dataset_free = []
    for root, config in _templates():
        actual = _read_config(root, contents=yaml.safe_dump(config).encode())
        if "dataset" not in config["evaluator"] and config["evaluator"].get("type") != "remote":
            dataset_free.append(actual["evaluator"]["type"])
            assert "dataset" not in actual["evaluator"]
    assert {"solver", "custom"}.issubset(dataset_free)


@pytest.mark.parametrize(
    "dataset",
    [
        {"mode": "files", "files": ["missing.csv"]},
        {"mode": "directory", "path": "missing"},
        {"mode": "glob", "pattern": "missing/*.csv"},
    ],
)
def test_legacy_explicit_dataset_still_required(dataset):
    """An absent input is different from a task with no dataset setting."""
    root, config = next((root, item) for root, item in _templates() if item["evaluator"].get("type") == "custom")
    config["evaluator"]["dataset"] = dataset
    with pytest.raises(ValueError, match="[Dd]ataset"):
        _read_config(root, contents=yaml.safe_dump(config).encode())
