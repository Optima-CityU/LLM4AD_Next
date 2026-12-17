"""Read Git history as data, without running Git or copying its object store.

Only local refs, reflog transitions and reachable commit metadata survive. Blobs,
trees, signatures, author identities, remote refs and settings are never emitted.
"""

from __future__ import annotations

import hashlib
import re
import zlib
from collections.abc import Callable, Iterable
from graphlib import TopologicalSorter
from io import BytesIO
from pathlib import Path
from typing import Annotated

from pydantic import AfterValidator, BaseModel, ConfigDict, Field

from app.services.evolution_archive_history_records import public_text, safe_path

REPOSITORIES = {"workspace", "candidate", "run", "repo"}
_MAX_ENTRIES = 4096
_MAX_COMMIT = 64 * 1024
_HASH = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")
_Hash = Annotated[str, Field(pattern=r"^[0-9a-f]{40}([0-9a-f]{24})?$")]
_Timestamp = Annotated[int, Field(ge=0, le=253402300799)]
_Read = Callable[[Path], bytes | None]
_Files = Callable[[Path], Iterable[Path]]


def _ref(name: str) -> str:
    if not name.startswith(("refs/heads/", "refs/tags/")) or ".." in name or not safe_path(name):
        raise ValueError("Invalid offline reference")
    return name


_Ref = Annotated[str, AfterValidator(_ref)]


class _Commit(BaseModel):
    id: _Hash
    tree: _Hash
    parents: list[_Hash] = Field(max_length=64)
    time: _Timestamp
    subject: Annotated[str, Field(max_length=512), AfterValidator(public_text)]


class _Transition(BaseModel):
    ref: _Ref | None
    old: _Hash
    new: _Hash
    time: _Timestamp


class _Repository(BaseModel):
    model_config = ConfigDict(strict=True)
    head: _Hash | _Ref | None
    refs: dict[_Ref, _Hash] = Field(max_length=_MAX_ENTRIES)
    commits: list[_Commit] = Field(max_length=_MAX_ENTRIES)
    transitions: list[_Transition] = Field(max_length=_MAX_ENTRIES)


def repository(value: dict) -> dict:
    """Project a single inert graph and reject empty or ambiguous histories."""
    data = _Repository.model_validate(value, strict=True)
    if not data.refs and not data.transitions and not (data.head and _HASH.fullmatch(data.head)):
        raise ValueError("Empty Git evidence")
    if len({commit.id for commit in data.commits}) != len(data.commits):
        raise ValueError("Duplicate Git commit")
    # Missing parents are legitimate for a shallow clone. A loop is never legitimate.
    graph = TopologicalSorter({commit.id: commit.parents for commit in data.commits})
    graph.prepare()
    return data.model_dump()


def _lines(raw: bytes | None) -> Iterable[bytes]:
    """Read bounded text records even when a file has a pathological number of lines."""
    for index, line in enumerate(BytesIO(raw or b"")):
        if index >= 3 * _MAX_ENTRIES or len(line) > _MAX_COMMIT:
            raise ValueError("Excessive Git metadata")
        yield line.rstrip(b"\r\n")


def _inflate(raw: bytes) -> bytes:
    """Bound expansion independently of the claimed object size."""
    stream = zlib.decompressobj()
    try:
        body = stream.decompress(raw, _MAX_COMMIT + 1)
    except zlib.error as exc:
        raise ValueError("Invalid Git object") from exc
    if not stream.eof or len(body) > _MAX_COMMIT:
        raise ValueError("Truncated or oversized Git object")
    return body


def _packed_commits(directory: Path, read: _Read, files: _Files) -> dict[str, bytes]:
    """Use v2 pack indexes to find ordinary commits without inflating blobs or deltas."""
    commits = {}
    expanded = 0
    for path in files(directory):
        if not re.fullmatch(r"pack-[0-9a-f]{40}\.idx", path.name) or path.parent != directory:
            continue
        index = read(path)
        if not index or index[:8] != b"\xfftOc\x00\x00\x00\x02":
            continue
        count = int.from_bytes(index[1028:1032], "big")
        # Fanout, SHA-1 table, CRCs, offsets, then two checksums. Large-offset
        # packs are outside the portable per-file limit.
        if count > 100_000 or len(index) != 1032 + count * 28 + 40:
            continue
        pack = read(path.with_suffix(".pack"))
        if not pack or pack[:4] != b"PACK" or pack[-20:] != index[-40:-20]:
            continue
        for item in range(count):
            start = 1032 + 24 * count + 4 * item
            offset = int.from_bytes(index[start : start + 4], "big")
            if not 12 <= offset < len(pack) - 20 or (pack[offset] >> 4) & 7 != 1:
                continue
            first = offset
            while pack[offset] & 128 and offset - first < 5:
                offset += 1
            body = _inflate(pack[offset + 1 : offset + 1 + _MAX_COMMIT])
            expanded += len(body)
            if expanded > 8 * 1024 * 1024 or len(commits) >= _MAX_ENTRIES:
                raise ValueError("Too many packed Git commits")
            key = 1032 + 20 * item
            commits[index[key : key + 20].hex()] = body
    return commits


def _commit(identity: str, body: bytes) -> dict:
    """Check the Git content address before retaining any fields from an object."""
    content = f"commit {len(body)}\0".encode() + body
    digest = hashlib.new("sha1" if len(identity) == 40 else "sha256", content, usedforsecurity=False)
    if digest.hexdigest() != identity:
        raise ValueError("Git object digest mismatch")
    header, _, message = body.decode("utf-8", "replace").partition("\n\n")
    lines = header.splitlines()
    stamp = next((line for line in lines if line.startswith("committer ")), "")
    if not stamp or not lines[0].startswith("tree "):
        raise ValueError("Incomplete Git commit")
    return _Commit(
        id=identity,
        tree=lines[0][5:],
        parents=[line[7:] for line in lines if line.startswith("parent ")],
        time=int(stamp.rsplit(" ", 2)[-2]),
        subject=message.partition("\n")[0][:512],
    ).model_dump()


def capture(root: Path, read: _Read, files: _Files) -> tuple[dict | None, bool]:
    """Read local history with the caller's shared time, path and size guards.

    Args:
        root: The exact candidate .git directory, never a worktree pointer.
        read: Bounded regular-file reader pinned to the configured home.
        files: Bounded directory walker with link rejection.

    Returns:
        The passive repository summary and whether any graph nodes were unavailable.
    """
    refs: dict[str, str] = {}
    changes = []
    partial = False
    head = (read(root / "HEAD") or b"").decode().strip().removeprefix("ref: ") or None
    if head and not _HASH.fullmatch(head):
        head = _ref(head)
    for line in _lines(read(root / "packed-refs")):
        sha, _, ref = line.decode().partition(" ")
        if ref.startswith(("refs/heads/", "refs/tags/")) and _HASH.fullmatch(sha):
            refs[_ref(ref)] = sha
    for folder in ("heads", "tags"):
        for file in files(root / "refs" / folder):
            sha = (read(file) or b"").decode().strip()
            if _HASH.fullmatch(sha):
                refs[_ref(file.relative_to(root).as_posix())] = sha
    if len(refs) > _MAX_ENTRIES:
        raise ValueError("Too many Git refs")
    for path in [root / "logs/HEAD", *files(root / "logs/refs/heads")]:
        branch = None if path.name == "HEAD" else _ref(path.relative_to(root / "logs").as_posix())
        for line in _lines(read(path)):
            # Field boundaries exclude actor, email and messages (including URLs).
            info = line.partition(b"\t")[0].split()
            if len(info) >= 5 and info[-2].isdigit():
                changes.append({"ref": branch, "old": info[0].decode(), "new": info[1].decode(), "time": int(info[-2])})
            if len(changes) > _MAX_ENTRIES:
                raise ValueError("Too many Git changes")
    if not (refs or changes or head and _HASH.fullmatch(head)):
        return None, False
    data = repository({"head": head, "refs": refs, "commits": [], "transitions": changes})
    pending = list(refs.values())
    if head and _HASH.fullmatch(head):
        pending.append(head)
    for change in changes:
        pending.extend([change["old"], change["new"]])
    seen: set[str] = set()
    packed = None
    while pending:
        identity = pending.pop()
        if identity in seen or not identity.strip("0"):
            continue
        if len(seen) >= _MAX_ENTRIES:
            partial = True
            break
        seen.add(identity)
        raw = read(root / "objects" / identity[:2] / identity[2:])
        try:
            if raw:
                header, _, body = _inflate(raw).partition(b"\0")
                if header != f"commit {len(body)}".encode():
                    raise ValueError("Expected a Git commit")
            else:
                if packed is None:
                    packed = {}
                    packed = _packed_commits(root / "objects/pack", read, files)
                body = packed.get(identity, b"")
            commit = _commit(identity, body)
        except ValueError:
            partial = True
            continue
        data["commits"].append(commit)
        pending.extend(commit["parents"])
    return data, partial
