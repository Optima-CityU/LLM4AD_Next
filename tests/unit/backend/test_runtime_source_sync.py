"""Filesystem regressions for saved-source and unpublished-worktree reconciliation."""

from __future__ import annotations

import importlib
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from threading import Event

import pytest

ROOT = Path(__file__).resolve().parents[3]
BACKEND = ROOT / "src/backend"
MODULE = "app.services.runtime_source_sync"
pytestmark = pytest.mark.unit


@pytest.fixture
def sync_module(monkeypatch):
    """Load the real pure helper without backend settings, storage, or services."""
    monkeypatch.syspath_prepend(str(BACKEND))
    return importlib.import_module(MODULE)


def test_import_does_not_load_platform_locking_modules():
    """Backend imports must succeed with either platform's locking module absent."""
    script = """
import builtins
import importlib
import sys

real_import = builtins.__import__

def import_without_platform_locks(name, *args, **kwargs):
    if name in {"fcntl", "msvcrt"}:
        raise ModuleNotFoundError(name)
    return real_import(name, *args, **kwargs)

sys.path.insert(0, sys.argv[1])
builtins.__import__ = import_without_platform_locks
importlib.import_module(sys.argv[2])
"""
    subprocess.run([sys.executable, "-c", script, str(BACKEND), MODULE], timeout=10, check=True)


def files(root: Path) -> dict[str, bytes]:
    """Read source bytes without including any private synchronization metadata."""
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
    }


def install(sync_module, root, entries, version="v1", *, preserve=False):
    """Install one synthetic immutable baseline without external storage."""
    return sync_module.sync_runtime_source(
        root, list(entries.items()), source_id=version, preserve_unpublished=preserve
    )


def test_same_baseline_keeps_unpublished_edit_and_file_identity(sync_module, tmp_path):
    """A later preparation cannot undo native edits after an unsuccessful turn."""
    root = tmp_path / "source"
    baseline = {"sections/05.md": b"template", "state.json": b"{}"}
    install(sync_module, root, baseline)
    edited = root / "sections/05.md"
    edited.write_bytes("An unpublished chapter.\n\u4e2d\u6587\u6b63\u6587".encode())
    before = edited.stat()
    expected = files(root)

    assert install(sync_module, root, baseline, preserve=True) == root

    assert files(root) == expected
    assert edited.stat().st_ino == before.st_ino
    assert edited.stat().st_mtime_ns == before.st_mtime_ns


def test_same_baseline_keeps_local_additions_and_deletions(sync_module, tmp_path):
    """Native additions and intentional removals survive another preparation."""
    root = tmp_path / "source"
    baseline = {"keep.md": b"keep", "removed.md": b"old"}
    install(sync_module, root, baseline)
    (root / "removed.md").unlink()
    (root / "new.md").write_bytes(b"local addition")
    expected = files(root)

    install(sync_module, root, baseline, preserve=True)

    assert files(root) == expected


def test_existing_untracked_tree_is_adopted_without_erasing_files(sync_module, tmp_path):
    """Migration has no trustworthy old baseline and must retain existing work."""
    root = tmp_path / "source"
    root.mkdir()
    (root / "draft.md").write_bytes(b"unpublished migration draft")
    (root / "local.md").write_bytes(b"local addition")
    expected = files(root)
    baseline = {"draft.md": b"template", "not-local.md": b"saved"}

    install(sync_module, root, baseline, preserve=True)

    assert files(root) == expected
    install(sync_module, root, baseline, preserve=True)
    assert files(root) == expected


def test_changed_baseline_merges_disjoint_changes(sync_module, tmp_path):
    """Saved updates apply while unrelated local content remains unpublished."""
    root = tmp_path / "source"
    baseline = {"draft.md": b"template", "references.bib": b"old bib"}
    install(sync_module, root, baseline)
    (root / "draft.md").write_bytes(b"local chapter")
    incoming = {"draft.md": b"template", "references.bib": b"new bib", "new-upstream.md": b"new"}

    install(sync_module, root, incoming, "v2", preserve=True)

    assert files(root) == {**incoming, "draft.md": b"local chapter"}


def test_overlapping_edit_conflicts_without_changing_either_tree(sync_module, tmp_path):
    """A same-file conflict preserves local bytes and the saved baseline."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"base"})
    (root / "draft.md").write_bytes(b"local")
    expected = files(root)

    marker = tmp_path / ".source-sync/baseline.json"
    previous_marker = marker.read_bytes()
    with pytest.raises(sync_module.SourceSyncConflict) as captured:
        install(sync_module, root, {"draft.md": b"upstream"}, "v2", preserve=True)

    assert files(root) == expected
    assert captured.value.paths == ("draft.md",)
    assert marker.read_bytes() == previous_marker


@pytest.mark.parametrize("existing_empty", [False, True])
def test_first_install_initializes_missing_or_empty_source(sync_module, tmp_path, existing_empty):
    """A new runtime receives saved bytes and no private marker inside source."""
    root = tmp_path / "source"
    if existing_empty:
        root.mkdir()
    incoming = {"sections/05.md": b"saved", "references.bib": b"bibliography"}

    install(sync_module, root, incoming, preserve=True)

    assert files(root) == incoming
    marker = tmp_path / ".source-sync/baseline.json"
    assert json.loads(marker.read_text())["source_id"] == "v1"
    if os.name != "nt":
        assert marker.stat().st_mode & 0o777 == 0o600
        assert marker.parent.stat().st_mode & 0o777 == 0o700
    assert {path.name for path in tmp_path.iterdir()} == {
        "source",
        ".source-sync",
        ".source-sync.lock",
    }


def test_default_committed_sync_deliberately_replaces_and_records_baseline(sync_module, tmp_path):
    """Explicit saved-source edits and restores retain replacement semantics."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"base", "old.md": b"old"})
    (root / "draft.md").write_bytes(b"local")
    (root / "local.md").write_bytes(b"local addition")
    incoming = {"draft.md": b"committed", "new.md": b"saved"}

    install(sync_module, root, incoming, "v2")

    assert files(root) == incoming
    (root / "draft.md").write_bytes(b"later local")
    install(sync_module, root, incoming, "v2", preserve=True)
    assert files(root) == {**incoming, "draft.md": b"later local"}


@pytest.mark.parametrize(
    ("base", "local", "upstream", "expected", "conflicts"),
    [
        (b"base", b"base", b"upstream", b"upstream", False),
        (b"base", b"local", b"base", b"local", False),
        (b"base", None, b"base", None, False),
        (b"base", b"base", None, None, False),
        (b"base", None, None, None, False),
        (None, b"addition", None, b"addition", False),
        (None, None, b"addition", b"addition", False),
        (None, b"same", b"same", b"same", False),
        (b"base", b"same", b"same", b"same", False),
        (None, b"local", b"upstream", None, True),
        (b"base", None, b"upstream", None, True),
        (b"base", b"local", None, None, True),
    ],
)
def test_three_way_add_edit_delete_cases(
    sync_module, tmp_path, base, local, upstream, expected, conflicts
):
    """Only conflicting changes to the same file require author resolution."""
    root = tmp_path / "source"
    original = {"other.md": b"old"}
    if base is not None:
        original["target.md"] = base
    install(sync_module, root, original)
    target = root / "target.md"
    if local is None:
        target.unlink(missing_ok=True)
    else:
        target.write_bytes(local)
    incoming = {"other.md": b"new"}
    if upstream is not None:
        incoming["target.md"] = upstream
    before = files(root)

    if conflicts:
        with pytest.raises(sync_module.SourceSyncConflict) as captured:
            install(sync_module, root, incoming, "v2", preserve=True)
        assert captured.value.paths == ("target.md",)
        assert files(root) == before
    else:
        install(sync_module, root, incoming, "v2", preserve=True)
        result = {"other.md": b"new"}
        if expected is not None:
            result["target.md"] = expected
        assert files(root) == result
        install(sync_module, root, incoming, "v2", preserve=True)
        assert files(root) == result


def test_changed_baseline_retains_local_empty_directory_and_permissions(sync_module, tmp_path):
    """A disjoint saved update preserves local directories and executable files."""
    root = tmp_path / "source"
    install(sync_module, root, {"script.sh": b"base", "other.md": b"old"})
    (root / "script.sh").write_bytes(b"local script")
    (root / "script.sh").chmod(0o755)
    (root / "new-directory/empty").mkdir(parents=True)
    (root / "new-directory/empty").chmod(0o750)

    install(sync_module, root, {"script.sh": b"base", "other.md": b"new"}, "v2", preserve=True)

    assert (root / "script.sh").read_bytes() == b"local script"
    assert (root / "new-directory/empty").is_dir()
    if os.name != "nt":
        assert (root / "script.sh").stat().st_mode & 0o777 == 0o755
        assert (root / "new-directory/empty").stat().st_mode & 0o777 == 0o750


def test_clean_directory_to_file_change_is_safe(sync_module, tmp_path):
    """An upstream directory replacement is allowed when its old files are clean."""
    root = tmp_path / "source"
    install(sync_module, root, {"folder/old.md": b"old"})

    install(sync_module, root, {"folder": b"new file"}, "v2", preserve=True)

    assert files(root) == {"folder": b"new file"}


@pytest.mark.parametrize("local_kind", ["file", "directory", "nested-file"])
def test_independent_additions_cannot_overwrite_file_directory_structure(
    sync_module, tmp_path, local_kind
):
    """Distinct path strings still conflict when one is the other's directory."""
    root = tmp_path / "source"
    install(sync_module, root, {"keep.md": b"keep"})
    if local_kind == "file":
        (root / "shared").write_bytes(b"local")
        incoming = {"keep.md": b"keep", "shared/upstream.md": b"saved"}
    else:
        (root / "shared/empty").mkdir(parents=True)
        if local_kind == "nested-file":
            (root / "shared/local.md").write_bytes(b"local")
        incoming = {"keep.md": b"keep", "shared": b"saved"}
    before = files(root)

    with pytest.raises(sync_module.SourceSyncConflict):
        install(sync_module, root, incoming, "v2", preserve=True)

    assert files(root) == before
    if local_kind != "file":
        assert (root / "shared/empty").is_dir()


def test_baseline_advances_to_saved_bytes_not_unpublished_merged_content(sync_module, tmp_path):
    """A dirty chapter remains dirty across multiple saved baseline versions."""
    root = tmp_path / "source"
    original = {"draft.md": b"base", "other.md": b"old"}
    install(sync_module, root, original)
    (root / "draft.md").write_bytes(b"local chapter")
    saved = {"draft.md": b"base", "other.md": b"new"}
    install(sync_module, root, saved, "v2", preserve=True)
    before = files(root)
    marker = json.loads((tmp_path / ".source-sync/baseline.json").read_text())
    assert marker["files"]["draft.md"] != sync_module.hashlib.sha256(b"local chapter").hexdigest()

    with pytest.raises(sync_module.SourceSyncConflict):
        install(sync_module, root, {**saved, "draft.md": b"upstream chapter"}, "v3", preserve=True)

    assert files(root) == before


def test_missing_marker_migration_can_later_merge_disjoint_saved_files(sync_module, tmp_path):
    """Adoption protects unknown edits and deletions without blocking later additions."""
    root = tmp_path / "source"
    root.mkdir()
    (root / "draft.md").write_bytes(b"local chapter")
    install(sync_module, root, {"draft.md": b"base", "removed.md": b"old"}, preserve=True)

    install(
        sync_module,
        root,
        {"draft.md": b"base", "removed.md": b"old", "new.md": b"saved"},
        "v2",
        preserve=True,
    )

    assert files(root) == {"draft.md": b"local chapter", "new.md": b"saved"}


def test_deleting_all_source_files_is_not_treated_as_fresh_initialization(sync_module, tmp_path):
    """An empty tracked tree can represent intentional local file deletions."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"base"})
    (root / "draft.md").unlink()

    install(sync_module, root, {"draft.md": b"base"}, preserve=True)

    assert files(root) == {}


@pytest.mark.parametrize("preserve", [False, True])
@pytest.mark.parametrize(
    "kind",
    [
        "root",
        "file",
        "directory",
        "dangling",
        pytest.param("fifo", marks=pytest.mark.skipif(os.name == "nt", reason="POSIX FIFO")),
    ],
)
def test_unsafe_local_paths_are_never_followed_or_replaced(sync_module, tmp_path, preserve, kind):
    """Saved synchronization cannot touch external targets or block on a pipe."""
    project = tmp_path / "project"
    project.mkdir()
    root = project / "source"
    external = tmp_path / "external"
    external.mkdir()
    (external / "keep.md").write_bytes(b"outside")
    if kind == "root":
        make_symlink(root, external, directory=True)
    else:
        install(sync_module, root, {"keep.md": b"inside"})
        if kind == "fifo":
            os.mkfifo(root / "unsafe")
        else:
            target = (
                external
                if kind == "directory"
                else external / ("keep.md" if kind == "file" else "absent")
            )
            make_symlink(root / "unsafe", target, directory=kind == "directory")

    with pytest.raises(sync_module.SourceSyncConflict):
        install(sync_module, root, {"keep.md": b"new"}, "v2", preserve=preserve)

    assert files(external) == {"keep.md": b"outside"}
    if kind == "root":
        assert root.is_symlink()
    else:
        assert (root / "keep.md").read_bytes() == b"inside"


@pytest.mark.parametrize("kind", ["project", "state", "baseline", "lock"])
def test_symlinked_workspace_or_private_metadata_fails_closed(sync_module, tmp_path, kind):
    """A metadata or ancestor symlink cannot redirect source or baseline writes."""
    project = tmp_path / "project"
    external = tmp_path / "external"
    external.mkdir()
    sentinel = external / "keep"
    sentinel.write_bytes(b"outside")
    if kind == "project":
        make_symlink(project, external, directory=True)
    else:
        project.mkdir()
        if kind == "state":
            make_symlink(project / ".source-sync", external, directory=True)
        elif kind == "lock":
            make_symlink(project / ".source-sync.lock", sentinel)
        else:
            state = project / ".source-sync"
            state.mkdir()
            make_symlink(state / "baseline.json", sentinel)

    with pytest.raises(sync_module.SourceSyncConflict):
        install(sync_module, project / "source", {"draft.md": b"saved"}, preserve=True)

    assert files(external) == {"keep": b"outside"}


def make_symlink(path, target, *, directory=False):
    """Create a real link where the test account can create one."""
    try:
        path.symlink_to(target, target_is_directory=directory)
    except OSError as exc:
        if os.name == "nt" and exc.winerror in {50, 1314}:
            pytest.skip("Symbolic link creation is unavailable to this Windows process")
        raise
    assert path.is_symlink()


@pytest.mark.skipif(os.name != "nt", reason="Windows directory junctions")
@pytest.mark.parametrize("location", ["source", "entry", "state", "ancestor"])
def test_windows_junctions_are_rejected(sync_module, tmp_path, location):
    """A real Windows junction cannot redirect either source or metadata access."""
    project = tmp_path / "project"
    root = project / "source"
    external = tmp_path / "external"
    external.mkdir()
    (external / "keep.md").write_bytes(b"outside")
    if location != "ancestor":
        project.mkdir()
    if location == "entry":
        root.mkdir()
    junction = {
        "source": root,
        "entry": root / "nested",
        "state": project / ".source-sync",
        "ancestor": project,
    }[location]
    subprocess.run(["cmd.exe", "/c", "mklink", "/J", str(junction), str(external)], check=True)
    assert junction.is_junction()

    with pytest.raises(sync_module.SourceSyncConflict):
        install(sync_module, root, {"keep.md": b"saved"}, preserve=True)

    assert junction.is_junction()
    assert files(external) == {"keep.md": b"outside"}


@pytest.mark.skipif(os.name != "nt", reason="Windows hard-link validation")
def test_windows_hard_link_is_rejected(sync_module, tmp_path):
    """A Windows file entry cannot read an inode shared with a separate path."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"old"})
    external = tmp_path / "outside.md"
    external.write_bytes(b"outside")
    link = root / "link.md"
    os.link(external, link)

    with pytest.raises(sync_module.SourceSyncConflict) as captured:
        install(sync_module, root, {"draft.md": b"new"}, "v2")

    assert captured.value.paths == ("link.md",)
    assert files(root) == {"draft.md": b"old", "link.md": b"outside"}
    assert external.read_bytes() == b"outside"


@pytest.mark.skipif(os.name != "nt", reason="Windows path resolution")
@pytest.mark.parametrize(
    "entries",
    [
        {"file.md:stream": b"data"},
        {"nested/CON.txt": b"data"},
        {"file. ": b"data"},
        {"Docs/a.md": b"first", "docs/b.md": b"second"},
        {"file.md": b"first", "FILE.md": b"second"},
    ],
)
def test_windows_ambiguous_names_fail_before_install(sync_module, tmp_path, entries):
    """Reject Windows device names, alternate streams, and case aliases."""
    root = tmp_path / "source"
    install(sync_module, root, {"keep.md": b"old"})

    with pytest.raises(sync_module.SourceSyncConflict):
        install(sync_module, root, entries, "v2")

    assert files(root) == {"keep.md": b"old"}


@pytest.mark.parametrize(
    "path",
    ["../outside.md", "/outside.md", "a/../../outside.md", "C:\\outside.md", "", ".", "a\x00b"],
)
def test_unsafe_incoming_paths_do_not_modify_existing_source(sync_module, tmp_path, path):
    """An invalid saved entry fails before modifying either workspace tree."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"original"})
    with pytest.raises(sync_module.SourceSyncConflict):
        sync_module.sync_runtime_source(
            root, [(path, b"unsafe")], source_id="v2", preserve_unpublished=True
        )
    assert files(root) == {"draft.md": b"original"}


@pytest.mark.parametrize(
    "entries", [[("a.md", b"1"), ("a.md", b"2")], [("a", b"1"), ("a/b.md", b"2")]]
)
def test_incoming_duplicate_and_structure_conflicts_are_validated_first(
    sync_module, tmp_path, entries
):
    """Invalid archive structure cannot partially initialize a source directory."""
    with pytest.raises(sync_module.SourceSyncConflict):
        sync_module.sync_runtime_source(
            tmp_path / "source", entries, source_id="v1", preserve_unpublished=True
        )
    assert not (tmp_path / "source").exists()


@pytest.mark.parametrize(
    "content", ["{", "[]", '{"format":1,"source_id":"v1","files":{"../bad":"abc"}}']
)
def test_corrupt_baseline_cannot_be_silently_replaced(sync_module, tmp_path, content):
    """An unreadable tracking record cannot authorize overwriting dirty files."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"base"})
    (root / "draft.md").write_bytes(b"local")
    marker = tmp_path / ".source-sync/baseline.json"
    marker.write_text(content)
    with pytest.raises(sync_module.SourceSyncConflict):
        install(sync_module, root, {"draft.md": b"upstream"}, "v2", preserve=True)
    assert files(root) == {"draft.md": b"local"}
    assert marker.read_text() == content


def test_interrupted_transaction_requires_recovery_before_install(sync_module, tmp_path):
    """A crashed swap cannot make the next prepare overwrite its recoverable backup."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"base"})
    transaction = tmp_path / ".source-sync-crashed"
    transaction.mkdir()
    root.rename(transaction / "previous-source")
    marker = tmp_path / ".source-sync/transaction.json"
    marker.write_text('{"transaction":".source-sync-crashed"}')

    with pytest.raises(sync_module.SourceSyncConflict) as captured:
        install(sync_module, root, {"draft.md": b"incoming"}, "v2", preserve=True)

    assert captured.value.reason == "interrupted_source_sync"
    assert files(transaction / "previous-source") == {"draft.md": b"base"}
    assert not root.exists()


@pytest.mark.parametrize("failure", ["staged-write", "source-rename", "baseline-rename"])
@pytest.mark.parametrize("initial", [False, True])
def test_failed_install_restores_source_and_baseline(
    sync_module, tmp_path, monkeypatch, failure, initial
):
    """Disk errors leave the old bytes, modes, identities, and baseline recoverable."""
    root = tmp_path / "source"
    marker = tmp_path / ".source-sync/baseline.json"
    if not initial:
        install(sync_module, root, {"draft.md": b"base", "other.md": b"old"})
        (root / "draft.md").write_bytes(b"local")
        (root / "draft.md").chmod(0o640)
    old_files = files(root) if root.exists() else None
    old_baseline = marker.read_bytes() if marker.exists() else None
    old_stat = (root / "draft.md").stat() if root.exists() else None
    real_open, real_replace = Path.open, sync_module.os.replace

    def fail_write(path, mode="r", *args, **kwargs):
        if failure == "staged-write" and mode in {"wb", "xb"} and path.name == "other.md":
            raise OSError("injected staging failure")
        return real_open(path, mode, *args, **kwargs)

    def fail_replace(source, destination):
        if (
            (failure == "source-rename" and Path(destination) == root)
            or (failure == "baseline-rename" and Path(destination) == marker)
        ) and Path(source).name != "previous-source":
            raise OSError("injected commit failure")
        return real_replace(source, destination)

    monkeypatch.setattr(Path, "open", fail_write)
    monkeypatch.setattr(sync_module.os, "replace", fail_replace)
    with pytest.raises(OSError, match="injected"):
        install(sync_module, root, {"draft.md": b"base", "other.md": b"new"}, "v2", preserve=True)

    assert (files(root) if root.exists() else None) == old_files
    assert (marker.read_bytes() if marker.exists() else None) == old_baseline
    if old_stat is not None:
        new_stat = (root / "draft.md").stat()
        assert (new_stat.st_ino, new_stat.st_mode) == (old_stat.st_ino, old_stat.st_mode)
    assert not (tmp_path / ".source-sync/transaction.json").exists()
    assert not list(tmp_path.glob(".source-sync-*"))


def test_concurrent_native_write_during_staging_is_not_overwritten(
    sync_module, tmp_path, monkeypatch
):
    """Revalidation catches writes made after preparation captured local bytes."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"base", "other.md": b"old"})
    marker = tmp_path / ".source-sync/baseline.json"
    old_marker = marker.read_bytes()
    stage_source = sync_module._stage_source

    def write_while_staging(*args, **kwargs):
        stage_source(*args, **kwargs)
        (root / "draft.md").write_bytes(b"concurrent native edit")

    monkeypatch.setattr(sync_module, "_stage_source", write_while_staging)
    with pytest.raises(sync_module.SourceSyncConflict) as captured:
        install(sync_module, root, {"draft.md": b"base", "other.md": b"new"}, "v2", preserve=True)

    assert captured.value.reason == "workspace_changed"
    assert files(root) == {"draft.md": b"concurrent native edit", "other.md": b"old"}
    assert marker.read_bytes() == old_marker


def test_workspace_syncs_serialize_without_losing_unpublished_content(
    sync_module, tmp_path, monkeypatch
):
    """A second prepare sees the baseline committed by the first lock owner."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"base", "other.md": b"old"})
    (root / "draft.md").write_bytes(b"local")
    started, release, second_entered = Event(), Event(), Event()
    real_stage = sync_module._stage_source

    def held_stage(*args, **kwargs):
        started.set()
        assert release.wait(timeout=3)
        return real_stage(*args, **kwargs)

    def second_prepare():
        second_entered.set()
        return install(
            sync_module, root, {"draft.md": b"base", "other.md": b"new"}, "v2", preserve=True
        )

    monkeypatch.setattr(sync_module, "_stage_source", held_stage)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(
            install,
            sync_module,
            root,
            {"draft.md": b"base", "other.md": b"new"},
            "v2",
            preserve=True,
        )
        try:
            assert started.wait(timeout=3)
            second = pool.submit(second_prepare)
            assert second_entered.wait(timeout=3)
            assert not second.done()
        finally:
            release.set()
        assert first.result(timeout=3) == root
        assert second.result(timeout=3) == root

    assert files(root) == {"draft.md": b"local", "other.md": b"new"}


@pytest.mark.parametrize("fails", [False, True])
def test_workspace_lock_serializes_processes_and_releases_on_exit(sync_module, tmp_path, fails):
    """A second interpreter commits only after the first transaction releases its lock."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"old"})
    started = tmp_path / "child-started"
    child_sync = """
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from app.services.runtime_source_sync import sync_runtime_source
Path(sys.argv[2]).touch()
sync_runtime_source(Path(sys.argv[3]), [("draft.md", b"new")], source_id="v2")
"""

    class TransactionFailureError(Exception):
        """Signal a failure inside the first process's lock scope."""

    expected_exit = pytest.raises(TransactionFailureError) if fails else nullcontext()
    child = None
    try:
        with expected_exit, sync_module._workspace_lock(tmp_path):
            child = subprocess.Popen(
                [sys.executable, "-c", child_sync, str(BACKEND), str(started), str(root)]
            )
            deadline = time.monotonic() + 10
            while not started.exists() and child.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            assert started.exists()
            with pytest.raises(subprocess.TimeoutExpired):
                child.wait(timeout=0.3)
            assert (root / "draft.md").read_bytes() == b"old"
            if fails:
                raise TransactionFailureError
        assert child.wait(timeout=10) == 0
        assert (root / "draft.md").read_bytes() == b"new"
        marker = tmp_path / ".source-sync/baseline.json"
        assert json.loads(marker.read_text())["source_id"] == "v2"
    finally:
        if child is not None and child.poll() is None:
            child.kill()
            child.wait(timeout=5)


def test_failed_lock_acquisition_leaves_workspace_retryable(sync_module, tmp_path):
    """An invalid lock entry prevents writes and a later valid lock can be acquired."""
    root = tmp_path / "source"
    lock = tmp_path / ".source-sync.lock"
    lock.mkdir()

    with pytest.raises(sync_module.SourceSyncConflict) as captured:
        install(sync_module, root, {"draft.md": b"saved"})

    assert captured.value.reason == "unsafe_sync_metadata"
    assert not root.exists()
    lock.rmdir()
    install(sync_module, root, {"draft.md": b"saved"})
    assert (root / "draft.md").read_bytes() == b"saved"


def test_inconsistent_bytes_for_same_immutable_source_are_rejected(sync_module, tmp_path):
    """A reused version identifier cannot bypass baseline conflict detection."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"original"})

    with pytest.raises(sync_module.SourceSyncConflict) as captured:
        install(sync_module, root, {"draft.md": b"different"}, preserve=True)

    assert captured.value.reason == "immutable_baseline_changed"
    assert files(root) == {"draft.md": b"original"}


def test_missing_source_can_be_reinitialized_from_a_tracked_saved_baseline(sync_module, tmp_path):
    """A genuinely absent source mount is initialized without private marker leakage."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"saved"})
    (root / "draft.md").unlink()
    root.rmdir()

    install(sync_module, root, {"draft.md": b"saved"}, preserve=True)

    assert files(root) == {"draft.md": b"saved"}


@pytest.mark.skipif(os.name == "nt", reason="POSIX journal permissions")
def test_failed_journal_permissions_leave_no_interrupted_transaction(
    sync_module, tmp_path, monkeypatch
):
    """Failure before the first source rename must remain immediately retryable."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"original"})
    real_chmod = Path.chmod

    def fail_chmod(path, mode, **kwargs):
        if path.name == "transaction.json":
            raise OSError("injected journal permission failure")
        return real_chmod(path, mode, **kwargs)

    monkeypatch.setattr(Path, "chmod", fail_chmod)
    with pytest.raises(OSError, match="journal permission"):
        install(sync_module, root, {"draft.md": b"new"}, "v2", preserve=True)

    assert files(root) == {"draft.md": b"original"}
    assert not (tmp_path / ".source-sync/transaction.json").exists()


def test_failed_rollback_keeps_both_trees_and_blocks_further_prepare(
    sync_module, tmp_path, monkeypatch
):
    """An unavailable restore operation must retain the only local copy for recovery."""
    root = tmp_path / "source"
    install(sync_module, root, {"draft.md": b"base", "other.md": b"old"})
    (root / "draft.md").write_bytes(b"local")
    marker = tmp_path / ".source-sync/baseline.json"
    original_marker = marker.read_bytes()
    real_replace = sync_module.os.replace

    def fail_replace(source, destination):
        if Path(destination) == marker or Path(source).name == "previous-source":
            raise OSError("injected failed rollback")
        return real_replace(source, destination)

    monkeypatch.setattr(sync_module.os, "replace", fail_replace)
    with pytest.raises(sync_module.SourceSyncConflict) as captured:
        install(sync_module, root, {"draft.md": b"base", "other.md": b"new"}, "v2", preserve=True)
    assert captured.value.reason == "source_sync_recovery_required"
    journal = json.loads((tmp_path / ".source-sync/transaction.json").read_text())
    transaction = tmp_path / journal["transaction"]
    assert files(transaction / "previous-source") == {"draft.md": b"local", "other.md": b"old"}
    assert files(transaction / "failed-source") == {"draft.md": b"local", "other.md": b"new"}
    assert marker.read_bytes() == original_marker

    with pytest.raises(sync_module.SourceSyncConflict, match="resolve the conflict"):
        install(sync_module, root, {"draft.md": b"other"}, "v3", preserve=True)
    assert files(transaction / "previous-source") == {"draft.md": b"local", "other.md": b"old"}
