"""Exercise the build journal without Docker, a model or the object store."""

import hashlib
import json
import sqlite3
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlmodel import Session, SQLModel, create_engine

from app import models
from app.core.config import settings
from app.services import autodesign_journal as journal
from app.services import paper_service


@pytest.fixture
def env(tmp_path, monkeypatch):
    """Create only the local tables and directories used by the journal."""
    monkeypatch.setattr(settings, "DOCKER_PROJECT_HOME", str(tmp_path))
    engine = create_engine("sqlite://")
    tables = (
        models.User,
        models.Project,
        models.Task,
        models.PaperWorkspace,
        models.AutoDesignSession,
    )
    SQLModel.metadata.create_all(engine, tables=[table.__table__ for table in tables])
    with Session(engine) as db:
        owner = models.User(email="owner@example.test", hashed_password="unused")
        other = models.User(email="other@example.test", hashed_password="unused")
        project = models.Project(name="Project", user_id=owner.id)
        db.add_all([owner, other, project])
        db.commit()
        state = SimpleNamespace(db=db, owner=owner, other=other, project=project, home=tmp_path)
        state.ws = _session(state)
        state.draft = paper_service.paper_workspace_root(owner.id, state.ws) / "source/draft/demo"
        state.draft.mkdir(parents=True)
        yield state
    engine.dispose()


def _session(env, task=None):
    """Persist an optional version binding in a fresh workspace."""
    workspace = models.PaperWorkspace(user_id=env.owner.id, title="Design", mode="autodesign")
    session = models.AutoDesignSession(
        workspace_id=workspace.id, project_id=env.project.id, task_id=task.id if task else None
    )
    env.db.add_all([workspace, session])
    env.db.commit()
    return workspace.id


def _task(env, name, parent=None):
    """Create an actual unstarted task row."""
    task = models.Task(
        name=name,
        project_id=env.project.id,
        parent_id=parent.id if parent else None,
        group_id=(parent.group_id or parent.id) if parent else None,
        input_args={"iterations": 8},
    )
    env.db.add(task)
    env.db.commit()
    return task


def _bind(env, task):
    """Simulate the first publication committing the draft binding."""
    session = env.db.get(models.AutoDesignSession, env.ws)
    session.task_id = task.id
    session.published_task_id = task.id
    env.db.add(session)
    env.db.commit()


def _record(env, kind="edit", **options):
    """Capture a successful change in the original draft."""
    return journal.record_event(env.db, env.owner, env.ws, kind, project=env.draft, **options)


def _snapshot(env, event_id, path, **scope):
    """Return a single stored file, never the current editable source."""
    return journal.read_snapshot(
        env.db, env.owner, event_id=event_id, path=path, **(scope or {"workspace_id": env.ws})
    )


def test_draft_persists_exact_text_and_safe_revisions_across_publication(env):
    """Track an unbound draft without creating a task or requiring a runtime."""
    assert journal.read_journal(env.db, env.owner, workspace_id=env.ws)["events"] == []
    config = env.draft / "config.yaml"
    config.write_text("iterations: 3\n")
    path = env.draft / "a.py"
    original = "# 🌱\r\nx = 1\n".encode()
    path.write_bytes(original)
    first = _record(env)
    assert first["config"] == {"iterations": 3}
    assert first["id"] == _record(env)["id"]
    path.write_text("x = 2")
    second = _record(env)
    assert first["revision"] != second["revision"]
    path.unlink()
    third = _record(env)
    with Session(env.db.get_bind()) as fresh:
        draft = journal.read_journal(fresh, env.owner, workspace_id=env.ws)
    assert draft["provenance"] == "draft"
    assert draft["task_id"] is None and draft["variants"] == []
    assert [item["previous_event_id"] for item in draft["events"]] == [
        None,
        first["id"],
        second["id"],
    ]
    assert [item["path"] for item in third["files"]] == ["config.yaml"]
    assert _snapshot(env, first["id"], "a.py") == {
        "event_id": first["id"],
        "path": "a.py",
        "size": len(original),
        "sha256": hashlib.sha256(original).hexdigest(),
        "content": original.decode(),
    }
    root = _task(env, "Root")
    _bind(env, root)
    _record(env, "publish", task_id=root.id)
    result = journal.read_journal(env.db, env.owner, task_id=root.id)
    assert result["provenance"] == "exact" and result["source_task_id"] == str(root.id)
    assert [item["task_id"] for item in result["events"]] == [None, None, None, str(root.id)]
    assert _snapshot(env, first["id"], "a.py", task_id=root.id)["content"] == original.decode()


def test_family_scope_has_actual_origins_and_only_falls_back_to_ancestors(env):
    """Merge records for one version across sessions, excluding sibling history."""
    root = _task(env, "Root")
    child = _task(env, "Child", root)
    sibling = _task(env, "Sibling", root)
    leaf = _task(env, "Leaf", child)
    _task(env, "Unrelated")
    _bind(env, root)
    (env.draft / "x.py").write_text("root")
    first = _record(env, "publish", task_id=root.id)
    (env.draft / "x.py").write_text("child")
    creation = _record(
        env, "child", task_id=child.id, details={"parent_id": str(root.id), "seed": "best"}
    )
    second_ws = _session(env, child)
    change = journal.record_event(env.db, env.owner, second_ws, "parameters", task_id=child.id)
    result = journal.read_journal(env.db, env.owner, task_id=leaf.id, workspace_id=env.ws)
    assert result["provenance"] == "inherited"
    assert result["source_task_id"] == str(child.id)
    assert result["task_id"] == str(leaf.id) and result["root_task_id"] == str(root.id)
    assert {item["name"] for item in result["variants"]} == {"Root", "Child", "Sibling", "Leaf"}
    assert [row["id"] for row in result["events"]] == [creation["id"], change["id"]]
    assert result["events"][0]["details"] == {"seed": "best", "parent_id": str(root.id)}
    assert result["events"][-1]["workspace_id"] == str(second_ws)
    assert _snapshot(env, creation["id"], "x.py", task_id=leaf.id)["content"] == "child"
    result = journal.read_journal(env.db, env.owner, task_id=sibling.id, workspace_id=second_ws)
    assert result["source_task_id"] == str(root.id)
    assert [row["id"] for row in result["events"]] == [first["id"]]
    with pytest.raises(HTTPException) as rejected:
        _snapshot(env, creation["id"], "x.py", task_id=sibling.id)
    assert rejected.value.status_code == 404
    _record(env, "sync", task_id=leaf.id)
    own = journal.read_journal(env.db, env.owner, task_id=leaf.id)
    assert own["provenance"] == "exact" and [row["kind"] for row in own["events"]] == ["sync"]
    with pytest.raises(HTTPException):
        _snapshot(env, creation["id"], "x.py", task_id=leaf.id)


def test_metadata_hooks_are_bounded_idempotent_and_do_not_relabel_reverts(env):
    """Keep non-file changes distinct while allowing retries of the same operation."""
    turn = str(uuid.uuid4())
    details = {
        "title": "Design",
        "summary": "Score objective",
        "turn_id": turn,
        "ordinal": 0,
        "thinking": "private reasoning",
        "prompt": "full request",
        "tool_input": {"value": "hidden"},
    }
    brief = journal.record_event(env.db, env.owner, env.ws, "brief", details=details)
    assert brief["files"] == [] and brief["revision"] is None
    assert brief["details"] == {
        "title": "Design",
        "summary": "Score objective",
        "turn_id": turn,
        "ordinal": 0,
    }
    for revision in ["a", "a", "b", "a"]:
        journal.record_event(
            env.db, env.owner, env.ws, "graph", details={**details, "studio_revision": revision}
        )
    result = journal.read_journal(env.db, env.owner, workspace_id=env.ws)
    assert [event["kind"] for event in result["events"]] == ["brief", "graph", "graph", "graph"]
    (env.draft / "demo.txt").write_text("first")
    once = _record(env, details={"idempotency_key": "request-one"})
    _record(env, "sync", details={"resolution": "keep_draft"})
    assert once == _record(env, details={"idempotency_key": "request-one"})
    (env.draft / "demo.txt").write_text("second")
    with pytest.raises(HTTPException) as conflict:
        _record(env, details={"idempotency_key": "request-one"})
    assert conflict.value.status_code == 409
    assert _snapshot(env, once["id"], "demo.txt")["content"] == "first"


def test_verification_is_real_scoped_and_immutable_with_no_pass_for_racing_edit(env):
    """Never confuse a verifier's report with the current file or a later check."""
    path = env.draft / "config.yaml"
    path.write_text("seed: 42\n")
    session = env.db.get(models.AutoDesignSession, env.ws)
    session.validation_report = {
        "status": "passed",
        "checks": [{"id": "evaluation", "status": "passed", "command": "never-expose"}],
        "files_sha256": {"config.yaml": hashlib.sha256(path.read_bytes()).hexdigest()},
        "project_path": "/workspace/source/draft/demo",
        "project_revision": "abc",
        "traceback": "private-debug",
        "report_path": "/workspace/.research/report.json",
        "package_path": "/tmp/raw-archive",
    }
    env.db.commit()
    good = _record(env, "validate")
    assert good["validation"] == {
        "status": "passed",
        "checks": [{"id": "evaluation", "status": "passed"}],
        "project_revision": "abc",
    }
    assert good["config"] == {"seed": 42}
    path.write_text("seed: 15\n")
    assert _record(env)["validation"] is None
    raced = _record(env, "validate")
    assert raced["revision"] is None and raced["files"] == [] and raced["truncated"]
    session.validation_report = {
        "status": "failed",
        "error": "Bad api_key=never-expose",
        "checks": [{"id": "config", "status": "failed", "error": "Bearer never-expose"}],
    }
    env.db.commit()
    failed = _record(env, "validate")
    assert failed["config"] == {"seed": 15}
    assert failed["validation"]["status"] == "failed"
    result = journal.read_journal(env.db, env.owner, workspace_id=env.ws)
    assert "never-expose" not in json.dumps(result)
    assert result["events"][0] == good
    assert _snapshot(env, good["id"], "config.yaml")["content"] == "seed: 42\n"


def test_redaction_precedes_persistence_in_text_configuration_checks_and_parameters(env):
    """Reject secret files and scrub hook metadata and draft content at rest."""
    root = _task(env, "My task")
    _bind(env, root)
    root.input_args = {
        "providers": [{"api_key": "private-value"}],
        "memory": {"mindmemos_api_key": "private-value"},
    }
    env.db.commit()
    (env.draft / "config.yaml").write_text(
        "planner:\n  max_tokens: 800\n  api_key: private-value\n"
        "memory:\n  access_token: private-value\n  password: |\n    private-value\n    private-value\n"
    )
    (env.draft / "main.py").write_text(
        'API_KEY = "private-value"\nAUTH_TOKEN = "private-value"\nclient = "https://user:private-value@host/x"\n'
        'secret_key = "private-value"\n# Bearer private-value\nurl = "https://host/?key=private-value"'
    )
    for hidden in (
        ".env",
        ".env.local",
        ".git/config",
        "secret.pem",
        "credentials.json",
        "id_rsa",
        "node_modules/x",
    ):
        path = env.draft / hidden
        path.parent.mkdir(exist_ok=True)
        path.write_text("private-value")
    changes = {
        "planner.max_tokens": {"before": 400, "after": 800},
        "providers.api_key": {"before": "private-value", "after": "private-value"},
        "nested": {"before": {}, "after": {"password": "private-value"}},
    }
    initial = journal.record_event(env.db, env.owner, env.ws, "brief")
    assert "private-value" not in json.dumps(initial["config"])
    entry = _record(
        env,
        "parameters",
        details={
            "changes": changes,
            "title": "Updated API_KEY=private-value",
            "reasoning": "private-value",
        },
    )
    assert [item["path"] for item in entry["files"]] == ["config.yaml", "main.py"]
    assert entry["config"]["planner"] == {"max_tokens": 800, "api_key": "[redacted]"}
    assert entry["details"]["changes"]["planner.max_tokens"] == {"before": 400, "after": 800}
    assert entry["details"]["changes"]["nested"]["after"] == {"password": "[redacted]"}
    assert "private-value" not in json.dumps(entry)
    for item in entry["files"]:
        saved = _snapshot(env, entry["id"], item["path"])
        assert "private-value" not in saved["content"]
        assert _digest(saved["content"]) == saved["sha256"]
    assert all(
        b"private-value" not in path.read_bytes()
        for path in env.draft.parents[2].rglob("*")
        if path.is_file() and not path.is_relative_to(env.draft)
    )


def _digest(text):
    """Compute the public snapshot hash from returned UTF-8 bytes."""
    return hashlib.sha256(text.encode()).hexdigest()


@pytest.mark.parametrize(
    "bad",
    ["../config.yaml", "/etc/passwd", "C:/temp/key", ".env", "a\\b", "a//b", "./x", "", "x\x00"],
)
def test_snapshot_rejects_traversal_and_aliases(env, bad):
    """Only exact manifest entries are candidates for a lookup."""
    row = _record(env)
    with pytest.raises(HTTPException) as invalid:
        _snapshot(env, row["id"], bad)
    assert invalid.value.status_code == 400


def test_no_foreign_user_or_cross_family_even_with_valid_identifiers(env):
    """A valid event, workspace and task must all authorize the same selection."""
    root = _task(env, "Owned")
    another = _task(env, "Other family")
    (env.draft / "x.py").write_text("owned")
    with pytest.raises(HTTPException):
        journal.read_journal(env.db, env.owner, task_id=root.id, workspace_id=env.ws)
    _bind(env, root)
    row = _record(env)
    assert row["task_id"] == str(root.id)
    env.other.is_superuser = True
    env.db.commit()
    for reader, options in [
        (env.other, {"task_id": root.id}),
        (env.other, {"workspace_id": env.ws}),
        (env.owner, {"task_id": another.id, "workspace_id": env.ws}),
        (env.owner, {"task_id": uuid.uuid4()}),
        (env.owner, {"workspace_id": uuid.uuid4()}),
    ]:
        with pytest.raises(HTTPException) as denied:
            journal.read_journal(env.db, reader, **options)
        assert denied.value.status_code == 404
        with pytest.raises(HTTPException):
            journal.read_snapshot(env.db, reader, event_id=row["id"], path="x.py", **options)
    with pytest.raises(HTTPException):
        journal.record_event(env.db, env.other, env.ws, "edit", project=env.draft)
    with pytest.raises(HTTPException):
        _record(env, task_id=another.id)
    with pytest.raises(HTTPException):
        _snapshot(env, row["id"], "x.py", task_id=another.id)
    with pytest.raises(HTTPException):
        journal.read_journal(env.db, env.owner)
    with pytest.raises(HTTPException):
        _record(env, "unsupported")
    assert len(journal.read_journal(env.db, env.owner, workspace_id=env.ws)["events"]) == 1


def test_legacy_no_workspace_is_a_pure_database_read_with_variants(env):
    """Do not materialize sessions, source files or a synthetic build for old tasks."""
    root = _task(env, "Legacy")
    child = _task(env, "Version", root)
    child.tag = "v2"
    env.db.commit()
    before = set(env.home.rglob("*"))
    result = journal.read_journal(env.db, env.owner, task_id=child.id)
    assert result["provenance"] == "legacy"
    assert result["events"] == [] and result["source_task_id"] is None
    assert result["workspace_id"] is None and result["root_task_id"] == str(root.id)
    assert [item["name"] for item in result["variants"]] == ["Legacy", "Version"]
    assert result["variants"][1]["parent_id"] == str(root.id)
    assert result["variants"][1]["tag"] == "v2"
    assert set(env.home.rglob("*")) == before


def test_snapshot_excludes_unsafe_and_oversize_members(env, monkeypatch):
    """Avoid loading devices, binaries, symlinks or linked sibling artifacts."""
    outside = env.home / "outside"
    outside.write_text("private data")
    (env.draft / "symlink").symlink_to(outside)
    (env.draft / "directory").symlink_to(env.home, target_is_directory=True)
    (env.draft / "hardlink").hardlink_to(outside)
    (env.draft / "large").write_bytes(b"x" * (journal._MAX_FILE + 1))
    (env.draft / "blob").write_bytes(b"\x00")
    (env.draft / "invalid").write_bytes(b"\xff")
    (env.draft / "ok").write_text("readable")
    row = _record(env)
    assert row["truncated"] and [item["path"] for item in row["files"]] == ["ok"]
    for name in ["directory/outside", "hardlink", "symlink", "large", "blob", "invalid"]:
        with pytest.raises(HTTPException) as missing:
            _snapshot(env, row["id"], name)
        assert missing.value.status_code == 404
    for project in [
        env.home,
        env.draft / "directory",
        env.draft / "../demo",
        env.draft.parents[1],
        env.draft.relative_to(env.home),
    ]:
        with pytest.raises(HTTPException):
            journal.record_event(env.db, env.owner, env.ws, "edit", project=project)
    monkeypatch.setattr(journal, "_MAX_TOTAL", 5)
    assert _record(env)["files"] == []


def test_event_and_blob_write_rollback_together_without_touching_application_session(env):
    """A failed insert must neither orphan a blob nor flush or undo a caller's work."""
    path = env.draft / "main.txt"
    path.write_text("exists")
    original = _record(env)
    database = env.draft.parents[2] / ".autodesign-journal/history.sqlite3"
    with closing(sqlite3.connect(database)) as local:
        local.execute(
            "CREATE TRIGGER fail BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk failure'); END"
        )
        local.commit()
        path.write_text("interrupted")
        pending = models.Task(project_id=env.project.id, name="Not flushed")
        env.db.add(pending)
        with pytest.raises(HTTPException) as failed:
            _record(env)
        assert failed.value.status_code == 503
        assert pending in env.db.new
        assert local.execute("SELECT count(*) FROM blobs").fetchone() == (1,)
        assert local.execute("SELECT count(*) FROM events").fetchone() == (1,)
        assert _snapshot(env, original["id"], "main.txt")["content"] == "exists"
        local.execute("DROP TRIGGER fail")
        local.commit()
        second = _record(env)
        assert second["id"] != original["id"]
        assert pending in env.db.new
        env.db.rollback()
        assert env.db.get(models.Task, pending.id) is None
        assert _snapshot(env, second["id"], "main.txt")["content"] == "interrupted"


def test_no_duplicate_content_and_corrupt_blob_is_not_read_from_live_disk(env):
    """Check digest and size, even if the live file happens to have the same name."""
    for name in ["a.txt", "b.txt"]:
        (env.draft / name).write_text("shared")
    first = _record(env)
    _record(env, "validate")
    database = env.draft.parents[2] / ".autodesign-journal/history.sqlite3"
    with closing(sqlite3.connect(database)) as local:
        assert local.execute("SELECT count(*) FROM blobs").fetchone() == (1,)
        local.execute("UPDATE blobs SET content = ?", (b"forged",))
        local.commit()
    with pytest.raises(HTTPException) as corrupted:
        _snapshot(env, first["id"], "a.txt")
    assert corrupted.value.status_code == 409


def test_bounded_timeline_keeps_newest_without_deleting_older_snapshots(env, monkeypatch):
    """The timeline cap does not remove evidence referenced by previous reads."""
    path = env.draft / "main.py"
    events = []
    for text in ["one", "two", "three", "four"]:
        path.write_text(text)
        events.append(_record(env))
    monkeypatch.setattr(journal, "_MAX_EVENTS", 2)
    history = journal.read_journal(env.db, env.owner, workspace_id=env.ws)
    assert history["truncated"] and [entry["id"] for entry in history["events"]] == [
        item["id"] for item in events[-2:]
    ]
    assert history["events"][0]["previous_event_id"] is None
    assert _snapshot(env, events[0]["id"], "main.py")["content"] == "one"
    monkeypatch.setattr(journal, "_MAX_JOURNAL", len(journal._json(events[-1])))
    page = journal.read_journal(env.db, env.owner, workspace_id=env.ws)
    assert page["truncated"] and [item["id"] for item in page["events"]] == [events[-1]["id"]]


def test_two_workers_retry_the_same_snapshot_only_once(env):
    """Exercise the workspace lock with simultaneous writes from separate connections."""
    (env.draft / "a").write_text("same")
    first = _record(env)
    barrier = Barrier(4)
    root = env.draft.parents[2]
    event = {
        key: item
        for key, item in first.items()
        if key not in {"id", "previous_event_id", "created_at"}
    }

    def append():
        barrier.wait(timeout=5)
        return journal._insert(root, {**event, "kind": "sync"}, {}, {})

    with ThreadPoolExecutor(max_workers=4) as workers:
        futures = [workers.submit(append) for _ in range(4)]
    assert len({future.result()["id"] for future in futures}) == 1
    assert [
        item["kind"]
        for item in journal.read_journal(env.db, env.owner, workspace_id=env.ws)["events"]
    ] == ["edit", "sync"]


@pytest.mark.parametrize("part", ["source", "draft", "journal", "database"])
def test_no_follow_for_intermediate_or_private_directory_links(env, part):
    """Refuse to follow forged parents or move history into a writable source."""
    root = env.draft.parents[2]
    outside = env.home / "unrelated"
    outside.mkdir()
    if part == "journal":
        (root / ".autodesign-journal").symlink_to(outside, target_is_directory=True)
    elif part == "database":
        private = root / ".autodesign-journal"
        private.mkdir(mode=0o700)
        (private / "history.sqlite3").symlink_to(outside / "not-owned.sqlite3")
    else:
        target = root / "source" if part == "source" else root / "source/draft"
        target.rename(outside / "moved")
        target.symlink_to(outside / "moved", target_is_directory=True)
    with pytest.raises(HTTPException):
        _record(env)
    assert not list(outside.rglob("*.sqlite3"))
    if part in {"journal", "database"}:
        with pytest.raises(HTTPException):
            journal.read_journal(env.db, env.owner, workspace_id=env.ws)


def test_recursive_yaml_aliases_and_binary_control_bytes_are_excluded(env):
    """Do not expand self-referential YAML or turn binary control bytes into prose."""
    (env.draft / "config.yaml").write_text("nested: &nested [*nested]\n")
    (env.draft / "binary").write_bytes(b"\x01\x02")
    row = _record(env)
    assert row["config"] is None
    assert row["truncated"]
    assert {item["path"] for item in row["files"]} == {"config.yaml"}


def test_plaintext_and_multiline_credentials_omitted_even_outside_main_config(env):
    """An ancillary configuration must not expose secret filenames or multi-line values."""
    for name in ("token", "secret.txt", "api-key.txt", "client_secret.json"):
        (env.draft / name).write_text("very-private")
    (env.draft / "notes.yml").write_text(
        'config:\n  "api_key": |\n    very-private\n    more-private\n'
    )
    row = _record(env)
    assert {item["path"] for item in row["files"]} == {"notes.yml"}
    stored = _snapshot(env, row["id"], "notes.yml")
    assert "very-private" not in stored["content"] and "more-private" not in stored["content"]


def test_compare_only_prior_comparable_payload_even_with_intervening_metadata(env):
    """Avoid false additions and removals between two different project roots."""
    sibling = env.draft.parent / "sibling"
    sibling.mkdir()
    (sibling / "other.py").write_text("different")
    (env.draft / "code.py").write_text("before")
    first = _record(env)
    other = journal.record_event(env.db, env.owner, env.ws, "edit", project=sibling)
    journal.record_event(env.db, env.owner, env.ws, "graph", details={"title": "Description"})
    (env.draft / "code.py").write_text("after")
    _record(env)
    entries = journal.read_journal(env.db, env.owner, workspace_id=env.ws)["events"]
    assert entries[1]["id"] == other["id"] and entries[1]["previous_event_id"] is None
    assert entries[-1]["previous_event_id"] == first["id"]


def test_wrong_version_report_does_not_become_child_verification(env):
    """Changing a selected family member cannot transfer prior verification status."""
    parent = _task(env, "Parent")
    child = _task(env, "Child", parent)
    _bind(env, parent)
    session = env.db.get(models.AutoDesignSession, env.ws)
    session.validation_report = {
        "status": "passed",
        "source_task_id": str(parent.id),
        "project_path": "/workspace/source/draft/demo",
        "checks": [{"id": "config", "status": "passed"}],
    }
    env.db.commit()
    assert _record(env, "validate", task_id=child.id)["validation"] is None
    assert _record(env, "validate", task_id=parent.id)["validation"]["status"] == "passed"
    other = env.draft.parent / "other"
    other.mkdir()
    unrelated = journal.record_event(
        env.db, env.owner, env.ws, "validate", task_id=parent.id, project=other
    )
    assert unrelated["validation"] is None


def test_project_cannot_capture_sibling_drafts_or_entire_workspace(env):
    """A scoped task cannot be credited with unrelated task inputs."""
    parent = _task(env, "Parent")
    child = _task(env, "Child", parent)
    sibling = _task(env, "Sibling", parent)
    _bind(env, parent)
    private = env.draft.parent / str(sibling.id)
    private.mkdir()
    (private / "secret-data.txt").write_text("sibling copy")
    for path in (private, env.draft.parent):
        with pytest.raises(HTTPException):
            journal.record_event(env.db, env.owner, env.ws, "edit", task_id=child.id, project=path)
    assert journal.read_journal(env.db, env.owner, workspace_id=env.ws)["events"] == []


def test_preexisting_bound_workspace_without_optional_project_id_uses_authorized_task(env):
    """Support legacy metadata without relying on the missing denormalized project key."""
    root = _task(env, "Root")
    _bind(env, root)
    session = env.db.get(models.AutoDesignSession, env.ws)
    session.project_id = None
    env.db.commit()
    row = _record(env)
    assert row["task_id"] == str(root.id)
    assert journal.read_journal(env.db, env.owner, task_id=root.id)["events"] == [row]
    assert journal.read_journal(env.db, env.owner, workspace_id=env.ws)["events"] == [row]


def test_new_child_published_from_verified_parent_keeps_later_parameter_snapshots(env):
    """Respect the persisted published-pair mapping when the project keeps its old directory."""
    parent = _task(env, "Parent")
    child = _task(env, "Child", parent)
    _bind(env, parent)
    env.draft = env.draft.rename(env.draft.parent / str(parent.id))
    session = env.db.get(models.AutoDesignSession, env.ws)
    session.published_task_id = child.id
    session.validation_report = {
        "status": "passed",
        "source_task_id": str(child.id),
        "project_path": "/workspace/source/draft/" + str(parent.id),
    }
    env.db.commit()
    (env.draft / "config.yaml").write_text("iterations: 5\n")
    published = _record(env, "publish", task_id=child.id)
    (env.draft / "config.yaml").write_text("iterations: 6\n")
    _record(env, "parameters", task_id=child.id)
    history = journal.read_journal(env.db, env.owner, task_id=child.id)
    assert [item["config"] for item in history["events"]] == [{"iterations": 5}, {"iterations": 6}]
    assert history["events"][-1]["previous_event_id"] == published["id"]
    assert history["events"][-1]["validation"] is None


def test_verification_does_not_attach_changed_manifest_after_input_disappears(env):
    """Do not label a draft revision with a check that ran before removing a file."""
    (env.draft / "main.py").write_text("main")
    session = env.db.get(models.AutoDesignSession, env.ws)
    session.validation_report = {
        "status": "passed",
        "files_sha256": {"main.py": _digest("main"), "deleted.py": _digest("deleted")},
    }
    env.db.commit()
    event = _record(env, "validate")
    assert event["truncated"] and event["revision"] is None and not event["files"]


def test_post_commit_record_does_not_reopen_an_application_transaction(env):
    """Even a just-expired user object must not force an application transaction."""
    env.db.commit()
    assert not env.db.in_transaction()
    row = _record(env)
    assert row["kind"] == "edit"
    assert not env.db.in_transaction()


def test_caps_on_file_count_and_configuration_keep_small_snapshot_usable(env, monkeypatch):
    """Retain config precedence and decline a partial project's deletion inference."""
    (env.draft / "alpha.txt").write_text("a")
    (env.draft / "beta.txt").write_text("b")
    (env.draft / "config.yaml").write_text("iterations: 20")
    monkeypatch.setattr(journal, "_MAX_FILES", 2)
    row = _record(env)
    assert row["truncated"] and row["config"] == {"iterations": 20}
    assert [item["path"] for item in row["files"]] == ["alpha.txt", "config.yaml"]
    assert _snapshot(env, row["id"], "alpha.txt")["content"] == "a"
