"""Bounded, passive file format for portable evolution experiments."""

from __future__ import annotations

import hashlib
import json
import re
import stat
import struct
import unicodedata
import zipfile
import zlib
from collections.abc import Callable, Iterable, Sequence
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import Any, BinaryIO

import yaml
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from yaml.events import AliasEvent

from app.core.config import settings

FORMAT = "llm4ad-evolution-project"
FORMAT_VERSION = 1
CHUNK = 1024 * 1024
MAX_DESCRIPTOR = 4 * CHUNK
MAX_INDEX = 32 * CHUNK
_RESERVED = re.compile(r"(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?", re.IGNORECASE)
_KEY = r"^[a-zA-Z0-9_-]{1,80}$"


class ArchiveNode(BaseModel):
    """Use local keys exclusively for archive edges and source references."""

    model_config = ConfigDict(extra="forbid")
    key: str = Field(pattern=_KEY)
    root: str = Field(pattern=_KEY)
    parent: str | None = Field(pattern=_KEY)
    active: bool
    number: int = Field(ge=0, le=2**31 - 1)


class Manifest(BaseModel):
    """Describe the included graph in canonical version order."""

    model_config = ConfigDict(extra="forbid")
    format: str = FORMAT
    format_version: int = FORMAT_VERSION
    llm4ad_version: str = Field(max_length=64, pattern=r"^[\w.+-]+$")
    versions: list[ArchiveNode]


def byte_limit() -> int:
    """Return the per-transfer limit for both stored and expanded content."""
    return settings.EVOLUTION_ARCHIVE_MAX_MB * CHUNK


def require(condition: Any, code: str = "invalid_structure", status: int = 400) -> None:
    """Return a stable, localized client error without paths, secrets or stack traces."""
    if not condition:
        raise HTTPException(status, code)


def bounded(condition: Any) -> None:
    """Apply the configured limit during streaming as well as during preflight."""
    require(condition, "too_large", 413)


def safe_path(value: str) -> str:
    """Reject non-canonical, unsafe or ambiguous ZIP names on all supported hosts."""
    require(isinstance(value, str) and 0 < len(value.encode("utf-8")) <= 1024)
    require(not re.search(r'[\x00-\x1f\x7f\\:"*?<>|]', value))
    pieces = value.split("/")
    require(len(pieces) <= 64)
    for name in pieces:
        require(
            name
            and not name.endswith((".", " "))
            and len(name.encode("utf-8")) <= 255
            and not _RESERVED.fullmatch(name)
        )
    return value


class ArchiveIndex:
    """Track case-folded file and directory names during streaming."""

    def __init__(self):
        self.members: dict[str, tuple[str, bool]] = {}
        self.explicit: set[str] = set()

    def add(self, name: str, directory: bool = False) -> None:
        """Detect duplicate files and ancestor collisions before extracting."""
        pieces = safe_path(name).split("/")
        require(name not in self.explicit)
        self.explicit.add(name)
        bounded(len(self.explicit) <= settings.EVOLUTION_ARCHIVE_MAX_FILES)
        for length in range(1, len(pieces) + 1):
            path = "/".join(pieces[:length])
            key = unicodedata.normalize("NFC", path).casefold()
            pair = (path, length < len(pieces) or directory)
            require(self.members.setdefault(key, pair) == pair)


def validate_graph(nodes: Sequence[ArchiveNode]) -> None:
    """Ensure that each ordered family forms one connected acyclic tree."""
    require(nodes, "empty")
    bounded(len(nodes) <= settings.EVOLUTION_ARCHIVE_MAX_VERSIONS)
    families: dict[str, str] = {}
    last_number: dict[str, int] = {}
    active: set[str] = set()
    for node in nodes:
        require(node.key not in families)
        if node.parent is None:
            require(node.key == node.root)
        else:
            require(families.get(node.parent) == node.root)
            require(node.number > last_number[node.root])
        last_number[node.root] = node.number
        families[node.key] = node.root
        if node.active:
            require(node.root not in active)
            active.add(node.root)
    require(active == set(families.values()))


def _pairs(pairs):
    data = {}
    for key, value in pairs:
        # Legacy YAML may index custom settings by integer. Check collisions
        # after applying the same JSON key conversion as the settings loader.
        if type(key) is int:
            key = str(key)
        if not isinstance(key, str) or key in data:
            raise ValueError("Duplicate or non-string key")
        data[key] = value
    return data


class _YamlLoader(yaml.SafeLoader):
    """Bound nested YAML and exclude aliases and duplicate fields."""

    def compose_node(self, parent, index):
        """Limit parse complexity before building an object tree."""
        if self.check_event(AliasEvent) or len(self.states) > 64:
            raise ValueError("Unsupported alias or excessive nesting")
        return super().compose_node(parent, index)

    def construct_mapping(self, node, deep=False):
        """Accept only plain dictionaries with unique JSON keys."""
        return _pairs(self.construct_pairs(node, deep=deep))


def parse_yaml(data: bytes) -> dict:
    """Read a mapping of JSON-compatible parameters without constructing classes."""
    bounded(len(data) <= MAX_DESCRIPTOR)
    try:
        config = yaml.load(data.decode("utf-8-sig"), Loader=_YamlLoader)
        require(isinstance(config, dict), "invalid_config")
        json.dumps(config, allow_nan=False, ensure_ascii=False).encode()
        return config
    except (yaml.YAMLError, ValueError, RecursionError, TypeError) as exc:
        raise HTTPException(400, "invalid_config") from exc


def read_json(path: Path, maximum: int = MAX_DESCRIPTOR) -> dict:
    """Load a bounded metadata document with no duplicate keys."""
    require(path.is_file(), "corrupt")
    bounded(path.stat().st_size <= maximum)
    try:
        data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_pairs)
        require(isinstance(data, dict), "corrupt")
        json.dumps(data, allow_nan=False, ensure_ascii=False).encode()
        return data
    except (ValueError, TypeError, RecursionError) as exc:
        raise HTTPException(400, "corrupt") from exc


def read_manifest(root: Path) -> Manifest:
    """Check format and references before processing any uploaded content."""
    data = read_json(root / "manifest.json")
    require(data.get("format") == FORMAT and data.get("format_version") == FORMAT_VERSION, "incompatible")
    try:
        manifest = Manifest.model_validate(data, strict=True)
    except ValidationError as exc:
        raise HTTPException(400, "invalid_structure") from exc
    validate_graph(manifest.versions)
    return manifest


def encode_json(data) -> bytes:
    """Encode compact, deterministic JSON for interchange and hashing."""
    return json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def file_digest(path: Path) -> str:
    """Compute a digest without buffering large files."""
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def chunks(stream: BinaryIO) -> Iterable[bytes]:
    """Read a bounded buffer at a time."""
    return iter(lambda: stream.read(CHUNK), b"")


class ArchiveWriter:
    """Serialize a checked archive incrementally and discard incomplete output."""

    def __init__(self, path: Path, check: Callable[[], None] | None = None):
        self.path = path
        self.check = check
        self.hashes: dict[str, str] = {}
        self.index = ArchiveIndex()
        self.size = 0

    def __enter__(self):
        self.archive = zipfile.ZipFile(self.path, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=4)
        return self

    def __exit__(self, exc_type, exc, traceback):
        ok = False
        try:
            with self.archive:
                if exc_type is None:
                    self.json("checksums.json", self.hashes, maximum=MAX_INDEX)
            bounded(self.path.stat().st_size <= byte_limit())
            ok = exc_type is None
        finally:
            if not ok:
                self.path.unlink(missing_ok=True)

    def json(self, name: str, content: dict, *, maximum: int = MAX_DESCRIPTOR) -> None:
        """Write one deterministic metadata member."""
        body = encode_json(content)
        bounded(len(body) <= maximum)
        self.write(name, [body])

    def reference(self, name: str, size: int) -> None:
        """Count a shared input towards expanded quotas and reject name collisions."""
        self.index.add(name)
        self.size += size
        bounded(self.size <= byte_limit())

    def write(self, name: str, content: Iterable[bytes]) -> str:
        """Return the checksum of the exact uncompressed bytes written."""
        self.index.add(name)
        digest = hashlib.sha256()
        with self.archive.open(name, "w", force_zip64=True) as output:
            for block in content:
                if self.check:
                    self.check()
                self.size += len(block)
                bounded(self.size <= byte_limit())
                digest.update(block)
                output.write(block)
        self.hashes[name] = digest.hexdigest()
        return self.hashes[name]


@contextmanager
def _open_zip(source: Path | BinaryIO):
    """Bound index size before ZipFile allocates member records."""
    with source.open("rb") if isinstance(source, Path) else nullcontext(source) as stream:
        stream.seek(0, 2)
        bounded(stream.tell() <= byte_limit())
        require(stream.tell() >= 22, "corrupt")
        # The ZIP central directory has a bounded trailing comment. Check both
        # classic and ZIP64 sizes before allocating the directory in zipfile.
        stream.seek(max(0, stream.tell() - 65557 - 76))
        tail = stream.read()
        start = tail.rfind(b"PK\x05\x06")
        require(start >= 0 and len(tail) - start >= 22, "corrupt")
        count, length = struct.unpack_from("<HI", tail, start + 10)
        if start >= 76 and tail[start - 20 : start - 16] == b"PK\x06\x07":
            require(tail[start - 76 : start - 72] == b"PK\x06\x06", "corrupt")
            count, length = struct.unpack_from("<QQ", tail, start - 44)
        bounded(count <= settings.EVOLUTION_ARCHIVE_MAX_FILES and length <= MAX_INDEX)
        stream.seek(0)
        with zipfile.ZipFile(stream) as archive:
            bounded(len(archive.infolist()) <= settings.EVOLUTION_ARCHIVE_MAX_FILES)
            yield archive


def extract_zip(source: Path | BinaryIO, root: Path) -> dict[str, str]:
    """Index first, then write exclusively into an empty private directory."""
    require(not root.is_symlink() and not any(root.iterdir()))
    index = ArchiveIndex()
    total = 0
    hashes = {}
    try:
        with _open_zip(source) as archive:
            for entry in archive.infolist():
                require(entry.orig_filename == entry.filename)
                index.add(entry.filename.removesuffix("/"), entry.is_dir())
                kind = stat.S_IFMT(entry.external_attr >> 16)
                require(kind in (0, stat.S_IFDIR if entry.is_dir() else stat.S_IFREG))
                require(not entry.flag_bits & 1 and entry.compress_type in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED})
                if entry.is_dir():
                    require(entry.file_size == 0)
                total += entry.file_size
                bounded(total <= byte_limit())
            for entry in archive.infolist():
                if entry.is_dir():
                    continue
                target = root / entry.filename
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                digest = hashlib.sha256()
                with archive.open(entry) as data, target.open("xb") as out:
                    for block in chunks(data):
                        digest.update(block)
                        out.write(block)
                    require(out.tell() == entry.file_size, "corrupt")
                hashes[entry.filename] = digest.hexdigest()
        require(hashes, "empty")
        return hashes
    except (zipfile.BadZipFile, UnicodeError, EOFError, ValueError, NotImplementedError, zlib.error) as exc:
        raise HTTPException(400, "corrupt") from exc


def check_integrity(root: Path, hashes: dict[str, str]) -> None:
    """Require exact inventory equality for native archives, including descriptors."""
    expected = read_json(root / "checksums.json", MAX_INDEX)
    require(expected == {k: v for k, v in hashes.items() if k != "checksums.json"}, "corrupt")
