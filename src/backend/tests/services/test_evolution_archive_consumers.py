"""Exercise historical task readers and local AutoDesign branching with isolated storage."""

import io
import uuid
import zipfile

import pytest
import yaml
from fastapi import HTTPException
from sqlmodel import select

from app import models
from app.core import env_detect
from app.core.config import settings
from app.schemas.autodesign import AutoDesignPublishRequest
from app.services import autodesign_results, paper_service, project_package_service
from app.services import autodesign_service as design
from app.services.task_service import workspace_download
from tests.services.test_autodesign_service import config as config
from tests.services.test_autodesign_service import entries as entries
from tests.services.test_autodesign_service import environment as environment
from tests.services.test_autodesign_service import make_task as make_task
from tests.services.test_autodesign_service import runtime_root, write_file
from tests.services.test_autodesign_service import verified_package as verified_package

BEST = "llm4ad/run/best/code/solver.py"


@pytest.mark.usefixtures("verified_package")
@pytest.mark.parametrize("binding", ["current", "legacy", "ambiguous", "unbound", "custom"])
def test_publication_inherits_only_an_exact_local_gateway(environment, make_task, binding):
    """Only the persisted remote evaluator can supply a gateway to a verified draft."""
    db, user = environment.db, environment.user
    parent = make_task()
    gateway = str(uuid.uuid4())
    fields = {
        "current": {"gateway_id": gateway},
        "legacy": {"gateway_ids": [gateway], "selection_mode": "selected"},
        "ambiguous": {"gateway_ids": [gateway, str(uuid.uuid4())]},
        "unbound": {"gateway_id": None},
    }
    if binding != "custom":
        parent.input_args = {**parent.input_args, "evaluator": {"type": "remote", **fields[binding]}}
        db.commit()
    session = design.resolve_task_session(db, user, parent.id)
    path = paper_service.paper_workspace_root(user.id, session.id) / "source/draft" / str(parent.id) / "config.yaml"
    draft = yaml.safe_load(path.read_text())
    draft["evaluator"] = {"type": "remote", "gateway_id": str(uuid.uuid4()), "parameters": {"limit": 7}}
    path.write_text(yaml.safe_dump(draft))
    design.validate_project(db, user, session.id, f"/workspace/source/draft/{parent.id}")
    result = design.prepare_task(db, user, session.id, AutoDesignPublishRequest())
    evaluator = result.task.input_args["evaluator"]
    assert evaluator.get("gateway_id") == (gateway if binding in {"current", "legacy"} else None)
    assert "gateway_ids" not in evaluator and "contract" not in evaluator
    assert evaluator["parameters"] == {"limit": 7}


def test_legacy_zip_does_not_bind_a_supplied_gateway(environment, make_task, config, entries):
    """A legacy package remains unbound even when its project already has a local task."""
    project_id = make_task().project_id
    config["evaluator"] = {"type": "remote", "gateway_id": str(uuid.uuid4())}
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as archive:
        for path, content in entries.items():
            archive.writestr(f"source/{path}", yaml.safe_dump(config) if path == "config.yaml" else content)
    task = project_package_service.import_task_package(environment.db, environment.user, project_id, stream)
    assert task.input_args["evaluator"]["gateway_id"] is None


@pytest.mark.parametrize("docker", [False, True])
def test_selected_home_supplies_workspace_results_and_best_seed(environment, make_task, monkeypatch, docker):
    """Downloads, bounded evidence reads and branching must all see the same owner's run."""
    db, user = environment.db, environment.user
    host, container = environment.home / "host", environment.home / "container"
    monkeypatch.setattr(settings, "HOST_PROJECT_HOME", str(host))
    monkeypatch.setattr(settings, "DOCKER_PROJECT_HOME", str(container))
    monkeypatch.setattr(env_detect, "is_running_in_docker", lambda: docker)
    task = make_task()
    session = design.resolve_task_session(db, user, task.id)
    relative = runtime_root(environment, task).relative_to(environment.home)
    active, stale = (container, host) if docker else (host, container)
    write_file(active / relative, BEST, "winner")
    write_file(stale / relative, BEST, "stale")
    path, _ = workspace_download.download_task_workspace(db, task.id, user)
    try:
        with zipfile.ZipFile(path) as archive:
            assert archive.read(BEST) == b"winner"
    finally:
        path.unlink()
    args = db, user, session.id, task.id
    assert autodesign_results.get_results(*args)["has_best_code"]
    evidence = autodesign_results.verified_evidence(*args, {"area": "run", "path": BEST})
    view = design.read_file(db, user, session.id, "run", BEST)
    assert view.content == "winner" and evidence["revision"] == view.revision
    result = design.create_child(*args, seed="best")
    child = db.get(models.Task, uuid.UUID(result["task_id"]))
    assert design._input_entries(child)["algorithm/solver.py"] == b"winner"


def test_workspace_name_uses_tree_order_for_equal_times(environment, make_task):
    """A low-ID grandchild follows its parent and precedes that parent's next sibling."""
    db = environment.db
    root = make_task()
    ids = [uuid.UUID(int=number) for number in (1, 2, 3)]
    fields = {"name": "branch", "group_id": root.id, "project_id": root.project_id, "created_time": root.created_time}
    leaf = models.Task(id=ids[0], parent_id=ids[1], **fields)
    parent = models.Task(id=ids[1], parent_id=root.id, **fields)
    sibling = models.Task(id=ids[2], parent_id=root.id, **fields)
    db.add_all([sibling, leaf, parent])
    db.commit()
    for number, task in enumerate((root, parent, leaf, sibling)):
        assert workspace_download._task_version_index(db, task) == number


def test_workspace_index_matches_separately_recovered_historical_branches(environment, make_task):
    """Each surviving branch uses its own version numbers when the old root is missing."""
    first = make_task()
    second = make_task(project=first.project)
    old_root = uuid.uuid4()
    for branch in (first, second):
        branch.group_id = branch.parent_id = old_root
    environment.db.commit()
    assert workspace_download._task_version_index(environment.db, first) == 0
    assert workspace_download._task_version_index(environment.db, second) == 0


def test_raw_workspace_remains_available_for_broken_legacy_tree(environment, make_task, monkeypatch):
    """Bad historical parent links cannot block the ordinary owner download."""
    monkeypatch.setattr(settings, "HOST_PROJECT_HOME", str(environment.home))
    root = make_task()
    child = make_task(parent=root, project=root.project)
    child.parent_id = child.id
    environment.db.commit()
    write_file(runtime_root(environment, child), "record.txt", "legacy")
    path, _ = workspace_download.download_task_workspace(environment.db, child.id, environment.user)
    try:
        with zipfile.ZipFile(path) as archive:
            assert archive.read("record.txt") == b"legacy"
    finally:
        path.unlink()


@pytest.fixture
def branch(environment, make_task, monkeypatch):
    """Start from a saved run with a valid relative candidate directory and obsolete files."""
    monkeypatch.setattr(settings, "HOST_PROJECT_HOME", str(environment.home))
    db, user = environment.db, environment.user
    parent = make_task()
    vcs = {**parent.input_args["version_control"], "local_path": "./algorithm/"}
    parent.input_args = {**parent.input_args, "version_control": vcs}
    db.commit()
    environment.storage.upload(f"{parent.input_data_path}/knapsack/algorithm/obsolete.py", b"old")
    session = design.resolve_task_session(db, user, parent.id)
    write_file(runtime_root(environment, parent), BEST, "winner")
    return db, user, session.id, parent.id


def test_best_seed_replaces_the_whole_candidate_once(branch, environment):
    """Canonical names must replace obsolete source without a second unused object prefix."""
    db, _, _, parent_id = branch
    store = environment.storage
    before = dict(store.files)
    result = design.create_child(*branch, seed="best", name="Winner", config_patch={"random_seed": 12})
    child = db.get(models.Task, uuid.UUID(result["task_id"]))
    assert child.name == "Winner" and child.input_args["random_seed"] == 12
    original = design._input_entries(db.get(models.Task, parent_id))
    expected = {name: data for name, data in original.items() if not name.startswith("algorithm/")}
    expected["algorithm/solver.py"] = b"winner"
    assert design._input_entries(child) == expected
    assert all(key.startswith(child.input_data_path + "/") for key in store.files.keys() - before.keys())
    assert all(store.files[key] == data for key, data in before.items())
    assert db.get(models.Task, parent_id).active_child_id == parent_id


def test_best_seed_rejects_a_redirected_snapshot(branch, environment):
    """The selected workspace must own the best-code directory as well as its files."""
    db, _, _, parent_id = branch
    code = (runtime_root(environment, db.get(models.Task, parent_id)) / BEST).parent
    elsewhere = environment.home / "elsewhere"
    code.rename(elsewhere)
    try:
        code.symlink_to(elsewhere, target_is_directory=True)
    except OSError:
        pytest.skip("Symbolic links are unavailable")
    with pytest.raises(HTTPException) as error:
        design.create_child(*branch, seed="best")
    assert error.value.status_code == 409
    assert db.exec(select(models.Task.id)).all() == [parent_id]


@pytest.mark.parametrize("failure", ["upload", "commit", "draft"])
def test_failed_best_seed_is_not_published(branch, environment, monkeypatch, failure):
    """A failed branch must leave the family, selection and stored inputs as they were."""
    db, user, session_id, parent_id = branch
    store = environment.storage
    before = dict(store.files)
    workspace = paper_service.paper_workspace_root(user.id, session_id)
    draft = workspace / "source/draft"
    state = workspace / ".research/autodesign"
    existing = set(draft.iterdir()) | set(state.iterdir())
    upload = store.upload
    ensure = design._ensure_draft

    def fail(*args, **kwargs):
        """Simulate a failure after the storage or filesystem write took effect."""
        if failure == "upload":
            upload(*args, **kwargs)
        elif failure == "draft":
            ensure(*args, **kwargs)
        raise OSError(failure)

    targets = {"upload": (store, "upload"), "commit": (db, "commit"), "draft": (design, "_ensure_draft")}
    monkeypatch.setattr(*targets[failure], fail)
    with pytest.raises(OSError, match=failure):
        design.create_child(*branch, seed="best")
    db.rollback()
    assert db.exec(select(models.Task.id)).all() == [parent_id]
    assert db.get(models.Task, parent_id).active_child_id is None
    assert store.files == before
    assert set(draft.iterdir()) | set(state.iterdir()) == existing


def test_best_seed_survives_lost_commit_confirmation(branch, environment, monkeypatch):
    """A committed database write remains the sole branch even if its response is lost."""
    db, _, _, parent_id = branch
    commit = db.commit

    def lose_confirmation():
        """Disconnect after the database accepted the transaction."""
        commit()
        raise OSError("connection closed after commit")

    monkeypatch.setattr(db, "commit", lose_confirmation)
    result = design.create_child(*branch, seed="best")
    child = db.exec(select(models.Task).where(models.Task.parent_id == parent_id)).one()
    assert result["task_id"] == str(child.id)
    assert design._input_entries(child)["algorithm/solver.py"] == b"winner"
    assert environment.storage.list_objects(child.input_data_path + "/")
