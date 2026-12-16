"""Exercise the ZIP boundary with real bytes and no external services."""

import io
import json
import stat
import zipfile

import pytest
from fastapi import HTTPException

from app.core.config import settings
from app.services.evolution_archive_format import (
    ArchiveWriter,
    check_integrity,
    extract_zip,
    parse_yaml,
    validate_graph,
)


def package(*items: str) -> io.BytesIO:
    """Build a real archive, including non-canonical names for rejection tests."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        for path in items:
            archive.writestr(path, "input")
    return buf


@pytest.mark.parametrize(
    "path",
    [
        "../escape",
        "a/../escape",
        "a\\b",
        "/home/x",
        "//share/file",
        "D:/path",
        "a/./b",
        "a//b",
        "a/CON",
        "a/aux.md",
        "a/suffix.",
        "folder/\x01",
        "a/b:stream",
    ],
)
def test_invalid_paths_rejected_before_extracting(tmp_path, path):
    with pytest.raises(HTTPException, match="invalid_structure"):
        extract_zip(package("sample/valid", path), tmp_path)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("other", ["input/FILE.txt", "Input/file.txt", "input/file.txt/sub", "input"])
def test_ambiguous_names_rejected(tmp_path, other):
    with pytest.raises(HTTPException, match="invalid_structure"):
        extract_zip(package("input/file.txt", other), tmp_path)


def test_symlink_and_size_limits(tmp_path, monkeypatch):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as zf:
        link = zipfile.ZipInfo("link")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(link, "file")
    with pytest.raises(HTTPException, match="invalid_structure"):
        extract_zip(stream, tmp_path)
    monkeypatch.setattr(settings, "EVOLUTION_ARCHIVE_MAX_FILES", 1)
    with pytest.raises(HTTPException, match="too_large"):
        extract_zip(package("a", "b"), tmp_path)
    monkeypatch.setattr(settings, "EVOLUTION_ARCHIVE_MAX_MB", 1)
    with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("file", b"A" * (1024 * 1024 + 1))
    with pytest.raises(HTTPException, match="too_large"):
        extract_zip(stream, tmp_path)


def test_checked_zip_and_corruption(tmp_path):
    path = tmp_path / "sample.zip"
    with ArchiveWriter(path) as writer:
        writer.json("manifest.json", {"format": "llm4ad-evolution-project"})
        writer.write("files/中文.md", [b"hello"])
    other = tmp_path / "other"
    other.mkdir()
    entries = extract_zip(path, other)
    check_integrity(other, entries)
    assert (other / "files/中文.md").read_bytes() == b"hello"
    for extra in ({"rogue": "0" * 64}, {"manifest.json": "1" * 64}):
        hashes = json.loads((other / "checksums.json").read_text())
        (other / "checksums.json").write_text(json.dumps({**hashes, **extra}))
        with pytest.raises(HTTPException, match="corrupt"):
            check_integrity(other, entries)


@pytest.mark.parametrize("raw", [b"key: &x [*x]", b"x: 1\nx: 2", b"not-a-dict", b"x: .inf"])
def test_ambiguous_configuration_is_rejected(raw):
    with pytest.raises(HTTPException, match="invalid_config"):
        parse_yaml(raw)


def node(key: str, root: str, parent: str | None, active=False):
    """Make a small graph independent of archive metadata."""
    from types import SimpleNamespace

    return SimpleNamespace(
        key=key, root=root, parent=parent, active=active, number=int(key[1:]) if key.startswith("v") else 0
    )


def test_all_branches_ordered_and_acyclic():
    root = node("v0", "v0", None, True)
    branch = node("v1", "v0", "v0")
    second = node("x", "x", None, True)
    validate_graph([root, branch, node("v2", "v0", "v0"), second])
    for broken in (
        [root, branch, branch],
        [root, node("x", "v0", "x")],
        [root, node("v1", "v0", "v2"), node("v2", "v0", "v1")],
        [root, node("x", "v0", "missing")],
        [root, second, node("v2", "v0", "x")],
        [root, node("v2", "v0", "v0", True)],
        [node("v0", "v0", None)],
    ):
        with pytest.raises(HTTPException, match="invalid_structure"):
            validate_graph(broken)
