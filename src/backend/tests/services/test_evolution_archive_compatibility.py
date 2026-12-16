"""Check compatibility of stored inputs and legacy packages across archive round trips."""

import uuid
import zipfile
from unittest.mock import patch

import pytest
import yaml
from fastapi import HTTPException

from app import models
from app.services import evolution_archive_export as export
from app.services.evolution_archive_format import parse_yaml
from tests.services.test_evolution_archives import commit, inspected, pack, selection
from tests.services.test_evolution_archives import env as env


def _prefix(env, index=3):
    """Return the fixture's storage root before the optional upload folder."""
    return f"{env.versions[index].input_data_path}/"


@pytest.mark.parametrize("layout", ["flat", "mixed", "wrapped"])
def test_keep_relative_inputs_under_one_restore_folder(env, layout):
    """Only a common wrapper can be removed without changing the saved references."""
    prefix = _prefix(env)
    wrapped = prefix + "knapsack/"
    files = env.store.files
    if layout == "flat":
        for path in env.store.list_objects(wrapped):
            files[prefix + path.removeprefix(wrapped)] = files.pop(path)
        env.versions[3].status = models.TaskStatus.COMPLETED
        env.db.commit()
    elif layout == "mixed":
        files[prefix + "extra/solver.py"] = b"second solver"
        files[prefix + "data/solver.py"] = b"third solver"
    else:
        files[prefix + ".keep"] = b""
        files[prefix + "validation.json"] = b"old receipt"
        files[wrapped + "empty/.keep"] = b""
    files[prefix + ".git/config"] = b"must stay private"
    files[prefix + ".ssh/config.txt"] = b"excluded"
    docs = inspected(env, pack(env, selection(env, "single")))
    item = docs.inputs[0]
    assert item.folder == ("knapsack" if layout == "wrapped" else "code")
    assert "excluded" in item.version.warnings
    relative = "knapsack/" if layout == "mixed" else ""
    assert (item.source / relative / "algorithm/solver.py").is_file()
    assert (item.source / relative / "data/sample/instance_001.json").is_file()
    assert not any(path.name in {"config", "config.txt", ".git", ".ssh"} for path in item.source.rglob("*"))
    if layout == "mixed":
        assert (item.source / "extra/solver.py").read_bytes() == b"second solver"
        assert (item.source / "data/solver.py").read_bytes() == b"third solver"
    if layout == "wrapped":
        assert (item.source / "empty/.keep").is_file()
        assert not (item.source / "validation.json").exists()
    restored = commit(env, docs)
    task = env.db.get(models.Task, restored.task_id)
    assert f"{task.input_data_path}/{item.folder}/{relative}algorithm/solver.py" in files


@pytest.mark.parametrize("folder", ["knapsack", " knapsack"])
def test_remove_same_named_wrapper_only_once_and_replace_stale_config(env, folder):
    """A saved nested directory with the same name as its wrapper is still input."""
    original = _prefix(env) + "knapsack/"
    prefix = _prefix(env) + folder + "/"
    for path in env.store.list_objects(original):
        env.store.files[prefix + path.removeprefix(original)] = env.store.files.pop(path)
    env.store.files[prefix + folder + "/solver.py"] = b"nested"
    env.store.files[prefix + "config.yaml"] = b"old: value"
    item = inspected(env, pack(env, selection(env, "single"))).inputs[0]
    assert item.folder == folder
    assert (item.source / folder / "solver.py").read_bytes() == b"nested"
    assert yaml.safe_load((item.source / "config.yaml").read_bytes())["random_seed"] == 103


@pytest.mark.parametrize("marker", [".keep", "code/.keep"])
def test_empty_input_markers_are_not_source_wrappers(env, marker):
    """An empty draft stays empty and private folders stay excluded."""
    prefix = _prefix(env)
    env.store.delete_many(env.store.list_objects(prefix))
    env.store.files[prefix + marker] = b""
    env.store.files[prefix + ".git/config"] = b"private"
    item = inspected(env, pack(env, selection(env, "single"))).inputs[0]
    assert item.folder == "code"
    assert item.version.size == 0
    assert {"missing_inputs", "excluded"} <= set(item.version.warnings)
    assert not (item.source / "config").exists()


@pytest.mark.parametrize("other_shared", [True, False])
def test_shared_paths_are_never_whitespace_normalized(env, other_shared):
    """The two names must stay distinct even when both are stored by reference."""
    prefix = _prefix(env) + "knapsack/"
    first = env.store.files[prefix + "table.bin"]
    second = b"y" * len(first)
    if other_shared:
        env.store.files[_prefix(env, 0) + "knapsack/second.bin"] = second
    env.store.files[prefix + " table.bin"] = first
    env.store.files[prefix + "table.bin"] = second
    item = inspected(env, pack(env, selection(env))).inputs[3]
    assert (item.source / " table.bin").read_bytes() == first
    assert (item.source / "table.bin").read_bytes() == second


def test_legacy_integer_settings_round_trip_without_key_collisions(env):
    """Accept integer keys the legacy reader converts into JSON object keys."""
    task = env.versions[3]
    evaluator = {**task.input_args["evaluator"], "parameters": {"weights": {1: 1.5, 2: 2.5}}}
    config = {**task.input_args, "evaluator": evaluator}
    prefix = _prefix(env) + "knapsack/"
    archive = env.tmp / "legacy.zip"
    with zipfile.ZipFile(archive, "w") as output:
        for name in env.store.list_objects(prefix):
            if not name.endswith("/.env"):
                output.writestr("example/" + name.removeprefix(prefix), env.store.files[name])
        output.writestr("example/config.yaml", yaml.safe_dump(config))
    docs = inspected(env, archive)
    assert docs.inputs[0].config["evaluator"]["parameters"]["weights"] == {"1": 1.5, "2": 2.5}
    result = commit(env, docs)
    env.user, env.project = env.foreign, env.db.get(models.Project, result.project_id)
    env.versions.append(env.db.get(models.Task, result.task_id))
    again = inspected(env, pack(env, selection(env, "single", -1)))
    assert again.inputs[0].config["evaluator"]["parameters"]["weights"] == {"1": 1.5, "2": 2.5}


@pytest.mark.parametrize("raw", [b"1: a\n'1': b", b"'1': a\n1: b", b"true: a", b"1.5: a", b"null: a"])
def test_legacy_keys_must_remain_unambiguous(raw):
    """Reject collisions in either order and nonintegral YAML key types."""
    with pytest.raises(HTTPException, match="invalid_config"):
        parse_yaml(raw)


def test_bad_sibling_is_only_a_warning_until_selected_for_packing(env):
    """An obsolete absolute path on another branch must not block a valid task."""
    bad = env.versions[1]
    bad.input_args = {**bad.input_args, "evaluator": {"type": "custom", "module": "/old/eval.py:Evaluator"}}
    env.db.commit()
    preview = export.get_options(env.db, env.user, env.project.id, None)
    assert [v.name for v in preview.versions if "invalid_config" in v.warnings] == [bad.name]
    assert "/old/" not in preview.model_dump_json()
    docs = inspected(env, pack(env, selection(env, "single")))
    assert [item.version.name for item in docs.inputs] == [env.versions[3].name]
    with pytest.raises(ValueError):
        pack(env, selection(env, "family"))
    assert len(list(env.tmp.glob("*.zip"))) == 1


def test_options_do_not_resolve_models_until_a_version_is_packed(env):
    """Preview uses saved labels without querying account providers."""
    version = env.versions[3]
    config = version.input_args
    version.input_args = {
        **config,
        "planner": {**config["planner"], "provider": str(uuid.uuid4()), "provider_model": "vendor/model"},
        "coder": {**config["coder"], "provider": "mock"},
    }
    env.db.commit()
    service = export.config_service
    with patch.object(service, "export_config", wraps=service.export_config) as resolve:
        preview = export.get_options(env.db, env.user, env.project.id, None)
        assert set(preview.versions[3].models) == {"mock", "vendor/model"}
        request = selection(env, "single")
        resolve.assert_not_called()
        item = inspected(env, pack(env, request)).inputs[0]
        resolve.assert_called_once_with(env.db, version)
    assert set(item.version.models) == {"mock", "vendor/model"}


def test_reserved_config_directory_is_not_a_second_config_file(env):
    """Ordinary input folders are independent of the version descriptor."""
    env.store.files[_prefix(env) + "knapsack/config.yaml/details.txt"] = b"notes"
    item = inspected(env, pack(env, selection(env, "single"))).inputs[0]
    assert (item.source / "config.yaml/details.txt").read_bytes() == b"notes"
    assert item.config["random_seed"] == 103


@pytest.mark.parametrize("empty_settings", [False, True])
def test_blank_saved_labels_still_produce_readable_descriptors(env, empty_settings):
    """Whitespace-only display labels have stable, nonempty fallbacks."""
    env.versions[3].name = "  "
    if empty_settings:
        env.versions[3].input_args = {}
    env.project.name = "   "
    env.db.commit()
    docs = inspected(env, pack(env, selection(env, "single")))
    assert docs.preview.name.strip()
    assert docs.inputs[0].version.name.strip()


def test_display_title_is_not_an_implicit_filesystem_path(env):
    """Use a safe generated configuration label without changing the visible name."""
    task = env.versions[3]
    task.name = "Vehicle routing / baseline"
    task.input_args = {}
    env.db.commit()
    item = inspected(env, pack(env, selection(env, "single"))).inputs[0]
    assert item.version.name == task.name
    assert item.config["project_name"] and "/" not in item.config["project_name"]


@pytest.mark.parametrize("scope", ["family", "project"])
def test_order_never_places_historical_child_before_its_parent(env, scope):
    """Preserve the recorded time but order a skewed branch parent first."""
    root, first, second, child, other = env.versions
    child.created_time = root.created_time
    env.db.commit()
    versions = inspected(env, pack(env, selection(env, scope))).preview.versions
    expected = [root, first, child, second] + ([other] if scope == "project" else [])
    assert [row.name for row in versions] == [task.name for task in expected]
    assert versions[2].parent == versions[1].key and versions[1].active
    assert versions[2].created_time == child.created_time
