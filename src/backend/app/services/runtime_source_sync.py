"""Reconcile immutable saved source with an unpublished runtime filesystem tree."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
from collections.abc import Iterable, Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath

_STATE_DIRECTORY = ".source-sync"
_BASELINE_FILE = "baseline.json"
_TRANSACTION_FILE = "transaction.json"
_HASH = re.compile(r"[0-9a-f]{64}\Z")


class SourceSyncConflict(RuntimeError):
    """Refuse an unsafe reconciliation without discarding unpublished files."""

    def __init__(self, paths: Iterable[str] = (), *, reason: str = "overlapping_changes") -> None:
        """Keep only relative conflict paths and a stable machine-readable reason."""
        self.paths = tuple(sorted(set(paths)))
        self.reason = reason
        super().__init__(
            "Saved source conflicts with unpublished workspace files; resolve the conflict before continuing"
        )


@dataclass
class _Tree:
    """Capture bytes, empty directories, and modes without following symlinks."""

    files: dict[str, bytes]
    directories: set[str]
    modes: dict[str, int]


def _relative_path(raw: str) -> str:
    """Validate a source path independently of backend or archive dependencies."""
    path = PurePosixPath(raw.replace("\\", "/"))
    if (
        "\x00" in raw
        or path.is_absolute()
        or PureWindowsPath(raw).drive
        or ".." in path.parts
        or not path.parts
    ):
        raise SourceSyncConflict(reason="unsafe_source_path")
    if os.name == "nt" and any(
        PureWindowsPath(part).is_reserved()
        or part.endswith((".", " "))
        or any(ord(char) < 32 or char in '<>:"|?*' for char in part)
        for part in path.parts
    ):
        raise SourceSyncConflict(reason="unsafe_source_path")
    return path.as_posix()


def _parents(paths: Iterable[str]) -> set[str]:
    """Return non-root parent directories implied by relative file paths."""
    return {
        str(parent) for raw in paths for parent in PurePosixPath(raw).parents if str(parent) != "."
    }


def _check_layout(files: Iterable[str], directories: Iterable[str] = ()) -> None:
    """Reject file/directory collisions before touching either installed tree."""
    names = set(files)
    folders = set(directories)
    folders |= _parents(names | folders)
    conflicts = names & folders
    if conflicts:
        raise SourceSyncConflict(conflicts, reason="file_directory_conflict")
    if os.name == "nt":
        seen = {}
        for path in sorted(names | folders):
            previous = seen.setdefault(path.casefold(), path)
            if previous != path:
                raise SourceSyncConflict([previous, path], reason="duplicate_source_path")


def _incoming(entries: Iterable[tuple[str, bytes]]) -> dict[str, bytes]:
    """Materialize validated entries before taking any installation action."""
    result = {}
    for raw, content in entries:
        path = _relative_path(raw)
        if path in result:
            raise SourceSyncConflict([path], reason="duplicate_source_path")
        if not isinstance(content, bytes):
            raise TypeError("Source entries must contain bytes")
        result[path] = content
    _check_layout(result)
    return result


def _hashes(files: dict[str, bytes]) -> dict[str, str]:
    """Compare content identities without storing draft bytes in baseline metadata."""
    return {path: hashlib.sha256(content).hexdigest() for path, content in files.items()}


def _check_ancestors(path: Path) -> None:
    """Refuse symlinked workspace and metadata ancestors without resolving them."""
    if any(parent.is_symlink() for parent in (path, *path.parents)):
        raise SourceSyncConflict(reason="unsafe_workspace_path")


def _read_posix_tree(root: Path) -> _Tree | None:
    """Read only regular files and directories, using no-follow file descriptors."""
    if not root.exists() and not root.is_symlink():
        return None
    result = _Tree({}, set(), {})

    def visit(directory: int, prefix: str) -> None:
        with os.scandir(directory) as children:
            for item in children:
                relative = f"{prefix}/{item.name}" if prefix else item.name
                info = item.stat(follow_symlinks=False)
                result.modes[relative] = stat.S_IMODE(info.st_mode)
                if stat.S_ISDIR(info.st_mode):
                    result.directories.add(relative)
                    child = os.open(
                        item.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory
                    )
                    try:
                        visit(child, relative)
                    finally:
                        os.close(child)
                elif stat.S_ISREG(info.st_mode):
                    descriptor = os.open(
                        item.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
                    )
                    with os.fdopen(descriptor, "rb") as stream:
                        before = os.fstat(stream.fileno())
                        if not stat.S_ISREG(before.st_mode) or (before.st_dev, before.st_ino) != (
                            info.st_dev,
                            info.st_ino,
                        ):
                            raise SourceSyncConflict([relative], reason="workspace_changed")
                        result.files[relative] = stream.read()
                        after = os.fstat(stream.fileno())
                        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                            after.st_size,
                            after.st_mtime_ns,
                            after.st_ctime_ns,
                        ):
                            raise SourceSyncConflict([relative], reason="workspace_changed")
                else:
                    raise SourceSyncConflict([relative], reason="unsafe_local_file")

    try:
        descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            result.modes[""] = stat.S_IMODE(os.fstat(descriptor).st_mode)
            visit(descriptor, "")
        finally:
            os.close(descriptor)
    except SourceSyncConflict:
        raise
    except OSError as exc:
        raise SourceSyncConflict(reason="unsafe_local_tree") from exc
    return result


def _read_windows_tree(root: Path) -> _Tree | None:
    """Walk validated Windows directory handles and read regular files."""
    from . import _runtime_source_sync_windows as windows

    result = _Tree({}, set(), {})

    def visit(directory: Path, prefix: str) -> None:
        with os.scandir(directory) as children:
            for item in children:
                relative = f"{prefix}/{item.name}" if prefix else item.name
                try:
                    if _relative_path(relative) != relative:
                        raise SourceSyncConflict([relative], reason="unsafe_local_file")
                    info = item.stat(follow_symlinks=False)
                    if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        raise SourceSyncConflict([relative], reason="unsafe_local_file")
                    path = directory / item.name
                    if stat.S_ISDIR(info.st_mode):
                        with windows.directory_handle(path):
                            result.directories.add(relative)
                            visit(path, relative)
                    elif stat.S_ISREG(info.st_mode):
                        result.files[relative] = windows.read_file(path)
                    else:
                        raise SourceSyncConflict([relative], reason="unsafe_local_file")
                except OSError as exc:
                    raise SourceSyncConflict([relative], reason="unsafe_local_file") from exc

    try:
        with ExitStack() as stack:
            try:
                stack.enter_context(windows.directory_handle(root))
            except FileNotFoundError:
                return None
            visit(root, "")
    except OSError as exc:
        raise SourceSyncConflict(reason="unsafe_local_tree") from exc
    _check_layout(result.files, result.directories)
    return result


def _read_tree(root: Path) -> _Tree | None:
    """Read a workspace tree with the current platform's no-follow operations."""
    return _read_windows_tree(root) if os.name == "nt" else _read_posix_tree(root)


@contextmanager
def _workspace_lock(project: Path) -> Iterator[None]:
    """Serialize explicit and preservation-aware syncs for a single workspace."""
    lock = project / ".source-sync.lock"
    if os.name == "nt":
        from . import _runtime_source_sync_windows as windows

        with ExitStack() as stack:
            try:
                stack.enter_context(windows.workspace_lock(lock))
            except OSError as exc:
                raise SourceSyncConflict(reason="unsafe_sync_metadata") from exc
            yield
        return

    import fcntl

    try:
        descriptor = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    except OSError as exc:
        raise SourceSyncConflict(reason="unsafe_sync_metadata") from exc
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise SourceSyncConflict(reason="unsafe_sync_metadata")
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def _prepare_directory(stack: ExitStack, path: Path, *, parents: bool) -> None:
    """Create workspace directories after validating their platform-specific paths."""
    if os.name == "nt":
        from . import _runtime_source_sync_windows as windows

        try:
            stack.enter_context(windows.workspace_directory(path, parents=parents))
        except OSError as exc:
            raise SourceSyncConflict(reason="unsafe_workspace_path") from exc
    else:
        _check_ancestors(path)
        path.mkdir(mode=0o777 if parents else 0o700, parents=parents, exist_ok=True)


def _baseline(state: Path) -> dict | None:
    """Read a trustworthy baseline, failing closed on corruption or interruption."""
    marker = state / _BASELINE_FILE
    try:
        if os.name == "nt":
            from . import _runtime_source_sync_windows as windows

            try:
                if windows.file_exists(state / _TRANSACTION_FILE):
                    raise SourceSyncConflict(reason="interrupted_source_sync")
            except OSError as exc:
                raise SourceSyncConflict(reason="unsafe_sync_metadata") from exc
            try:
                content = windows.read_file(marker)
            except FileNotFoundError:
                return None
        else:
            pending = state / _TRANSACTION_FILE
            if pending.exists() or pending.is_symlink():
                raise SourceSyncConflict(reason="interrupted_source_sync")
            if marker.is_symlink():
                raise SourceSyncConflict(reason="unsafe_sync_metadata")
            if not marker.exists():
                return None
            if not marker.is_file():
                raise ValueError("Baseline must be a regular file")
            content = marker.read_bytes()
        data = json.loads(content)
        if (
            not isinstance(data, dict)
            or data.get("format") != 1
            or not isinstance(data.get("source_id"), str)
            or not isinstance(data.get("files"), dict)
        ):
            raise ValueError("Invalid baseline")
        for path, digest in data["files"].items():
            if (
                _relative_path(path) != path
                or not isinstance(digest, str)
                or _HASH.fullmatch(digest) is None
            ):
                raise ValueError("Invalid baseline entry")
        _check_layout(data["files"])
        return data
    except (ValueError, TypeError, OSError) as exc:
        raise SourceSyncConflict(reason="invalid_source_baseline") from exc


def _merge(
    base: dict[str, str], local: _Tree, incoming: dict[str, bytes]
) -> tuple[dict[str, bytes], set[str]]:
    """Merge independent file changes and reject overlapping edits or removals."""
    local_hashes, incoming_hashes = _hashes(local.files), _hashes(incoming)
    result, conflicts = {}, []
    for path in base.keys() | local.files.keys() | incoming.keys():
        old, ours, theirs = base.get(path), local_hashes.get(path), incoming_hashes.get(path)
        if ours == old:
            content = incoming.get(path)
        elif theirs == old or ours == theirs:
            content = local.files.get(path)
        else:
            conflicts.append(path)
            continue
        if content is not None:
            result[path] = content
    if conflicts:
        raise SourceSyncConflict(conflicts)
    added_directories = local.directories - _parents(base)
    _check_layout(result, added_directories)
    return result, added_directories


def _stage_source(
    target: Path, entries: dict[str, bytes], directories: set[str], local: _Tree | None
) -> None:
    """Prepare the complete next tree before renaming the existing source."""
    target.mkdir()
    if os.name == "nt":
        from . import _runtime_source_sync_windows as windows

        # Exclusive creation rejects aliases resolved by the filesystem, including short names.
        folders = directories | _parents(entries.keys() | directories)
        try:
            with ExitStack() as stack:
                stack.enter_context(windows.directory_handle(target))
                for relative in sorted(folders, key=lambda value: (value.count("/"), value)):
                    path = target / relative
                    path.mkdir()
                    stack.enter_context(windows.directory_handle(path))
                for relative, content in entries.items():
                    with (target / relative).open("xb") as stream:
                        stream.write(content)
        except FileExistsError as exc:
            raise SourceSyncConflict(reason="duplicate_source_path") from exc
        return

    for relative in sorted(
        directories | _parents(entries), key=lambda value: (value.count("/"), value)
    ):
        (target / relative).mkdir(parents=True, exist_ok=True)
    for relative, content in entries.items():
        path = target / relative
        path.write_bytes(content)
    for path in [*target.rglob("*"), target]:
        relative = path.relative_to(target).as_posix()
        retained = local is not None and (
            path.is_dir() or local.files.get(relative) == entries.get(relative)
        )
        mode = (
            local.modes.get(relative, 0o777 if path.is_dir() else 0o666)
            if retained
            else (0o777 if path.is_dir() else 0o666)
        )
        path.chmod(mode)
        try:
            os.chown(path, 65534, 65534)
        except PermissionError:
            pass


def _install(
    root: Path,
    state: Path,
    entries: dict[str, bytes],
    directories: set[str],
    baseline: dict,
    local: _Tree | None,
    *,
    preserve: bool,
) -> None:
    """Commit staged source and baseline, restoring the old source on failure."""
    transaction = Path(tempfile.mkdtemp(prefix=".source-sync-", dir=root.parent))
    backup, staged = transaction / "previous-source", transaction / "source"
    pending = state / _TRANSACTION_FILE
    source_moved = installed = journaled = False
    cleanup = True
    transaction_handles = ExitStack()
    try:
        if os.name == "nt":
            from . import _runtime_source_sync_windows as windows

            transaction_handles.enter_context(windows.directory_handle(transaction))
        replace_source = (
            local is None
            or entries != local.files
            or not directories <= local.directories
            or not preserve
        )
        if replace_source:
            _stage_source(staged, entries, directories, local if preserve else None)
        manifest = transaction / _BASELINE_FILE
        with manifest.open("x", encoding="utf-8") as stream:
            stream.write(json.dumps(baseline, sort_keys=True) + "\n")
        if os.name != "nt":
            manifest.chmod(0o600)
            _check_ancestors(root.parent)
            _check_ancestors(state)
        if (preserve or os.name == "nt") and _read_tree(root) != local:
            raise SourceSyncConflict(reason="workspace_changed")
        if replace_source:
            with pending.open("x", encoding="utf-8") as journal:
                journaled = True
                journal.write(json.dumps({"transaction": transaction.name}) + "\n")
            if os.name != "nt":
                pending.chmod(0o600)
            if local is not None:
                os.replace(root, backup)
                source_moved = True
            os.replace(staged, root)
            installed = True
        os.replace(manifest, state / _BASELINE_FILE)
    except BaseException:
        try:
            if installed:
                os.replace(root, transaction / "failed-source")
            if source_moved:
                os.replace(backup, root)
        except OSError as exc:
            cleanup = False
            raise SourceSyncConflict(reason="source_sync_recovery_required") from exc
        raise
    finally:
        transaction_handles.close()
        if cleanup:
            if journaled:
                pending.unlink(missing_ok=True)
            shutil.rmtree(transaction, ignore_errors=True)


def sync_runtime_source(
    source_root: Path,
    entries: Iterable[tuple[str, bytes]],
    *,
    source_id: str,
    preserve_unpublished: bool = False,
) -> Path:
    """Install saved source while optionally retaining unpublished local changes.

    Args:
        source_root: Workspace source directory, with private metadata alongside it.
        entries: Validated saved-source paths and original byte contents.
        source_id: Immutable saved source identity used for baseline tracking.
        preserve_unpublished: Reconcile runtime work instead of deliberately replacing it.

    Returns:
        The installed source directory.

    Raises:
        SourceSyncConflict: If files overlap, paths are unsafe, or baseline recovery is required.
        OSError: If staging or installation fails; the old source is restored.
    """
    incoming = _incoming(entries)
    root = Path(source_root).absolute()
    with ExitStack() as stack:
        _prepare_directory(stack, root.parent, parents=True)
        stack.enter_context(_workspace_lock(root.parent))
        state = root.parent / _STATE_DIRECTORY
        _prepare_directory(stack, state, parents=False)
        previous = _baseline(state)
        local = _read_tree(root)
        baseline = {"format": 1, "source_id": source_id, "files": _hashes(incoming)}
        directories = set()
        if preserve_unpublished and local is not None:
            if previous is None:
                # An existing untracked tree is evidence of work, not permission to reset it.
                if local.files or local.directories:
                    incoming, directories = local.files, local.directories
            else:
                if previous["source_id"] == source_id and previous["files"] != baseline["files"]:
                    raise SourceSyncConflict(reason="immutable_baseline_changed")
                incoming, directories = _merge(previous["files"], local, incoming)
            if (
                previous == baseline
                and incoming == local.files
                and directories <= local.directories
            ):
                return root
        if os.name != "nt":
            root.parent.chmod(0o777)
        _install(root, state, incoming, directories, baseline, local, preserve=preserve_unpublished)
    return root
