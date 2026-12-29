"""Save successful analyses as passive, self-contained project files."""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from contextlib import contextmanager, suppress
from pathlib import Path

from llm4ad.evaluator.records import open_owned_file, owned_directory
from loguru import logger

from app.core.config import settings

FOLDER = re.compile(r"analysis-[0-9a-f]{16}")
LIMITS = {"analysis.py": 65536, "measurements.json": 2 * 1024**2, "llm4ad_analysis.py": 65536, "README.md": 8192}
MAX_SCRIPTS = 32
_GUIDE = b"""# AutoDesign analysis

Review the Python code and its dependencies before running it in an isolated
environment. In this directory, run `python analysis.py` with Python 3.12.
Install the libraries used by the script (for example pandas and matplotlib).
Relative outputs are written to the current directory. The built-in
population figure also accepts `python analysis.py --pdf` for vector output.

The bundled llm4ad_analysis module reads measurements.json, included when
exporting results. This contains current-version measurements only. Check
Experiment.current().summary()['partial'] for the candidate sample and
Experiment.current().population()['partial'] for population coverage when available.
Private configuration, logs, checkpoint bodies, selected files, and other
versions are not embedded. Scripts that use them need the original AutoDesign
session or equivalent authorized SDK snapshots in data/current and, for
comparisons, data/comparison. A full snapshot contains dataset.json,
manifest.json and the files enumerated in the manifest.
"""


def measurements(data: dict) -> bytes:
    """Retain numerical analysis inputs without raw files, account IDs or diagnostic text."""
    fields = (
        "status",
        "generation",
        "total",
        "successful",
        "partial",
        "duration_seconds",
        "best_id",
        "best_origin",
        "migrations",
        "directions",
        "units",
        "population",
    )
    projection = {key: data[key] for key in fields if key in data}
    projection["partial"] = bool(data.get("partial"))
    for section in ("candidates", "history", "islands"):
        projection[section] = []
        rows = data.get(section, [])
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError("Invalid saved measurement rows")
        for row in rows:
            item = {key: value for key, value in row.items() if key not in {"name", "evidence", "error"}}
            if section == "candidates":
                item["error"] = "Evaluation failed" if row.get("error") else None
            projection[section].append(item)
    return json.dumps(projection, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()


def bundle(source: bytes, data: bytes | None) -> dict[str, bytes]:
    """Supply the platform SDK and instructions instead of trusting executable helpers from an archive."""
    if not source.strip() or b"\0" in source or len(source) > LIMITS["analysis.py"]:
        raise ValueError("Invalid analysis source")
    source.decode("utf-8")
    files = {
        "analysis.py": source,
        "llm4ad_analysis.py": Path(__file__).with_name("llm4ad_analysis.py").read_bytes(),
        "README.md": _GUIDE,
    }
    if data is not None:
        if len(data) > LIMITS["measurements.json"]:
            raise ValueError("Analysis dataset too large")
        files["measurements.json"] = data
    return files


def folder_name(source: bytes, data: bytes | None) -> str:
    """Deduplicate repeated calculations with identical code and measurements."""
    return "analysis-" + hashlib.sha256(source + b"\0" + (data or b"")).hexdigest()[:16]


def inventory(root: Path) -> list[str]:
    """List only platform-managed package names within the authenticated task."""
    script = root / "script"
    try:
        with (
            owned_directory(script, settings.project_home_path) as parent,
            os.scandir(script if parent is None else parent) as entries,
        ):
            names = []
            for index, entry in enumerate(entries):
                if index >= 4096:
                    raise ValueError("Too many analysis packages")
                if FOLDER.fullmatch(entry.name) and entry.is_dir(follow_symlinks=False):
                    names.append(entry.name)
                    if len(names) > MAX_SCRIPTS:
                        raise ValueError("Too many analysis packages")
            return sorted(names)
    except FileNotFoundError:
        return []


def _read(folder: Path, name: str) -> bytes:
    with open_owned_file(folder / name, settings.project_home_path) as stream:
        if os.fstat(stream.fileno()).st_nlink != 1:
            raise ValueError("Linked scripts are unsupported")
        data = stream.read(LIMITS[name] + 1)
        if len(data) > LIMITS[name]:
            raise ValueError("Analysis file too large")
        return data


def read_bundle(root: Path, name: str) -> dict[str, bytes]:
    """Read only a complete generated package, rejecting stale or user-edited files."""
    if not FOLDER.fullmatch(name):
        raise ValueError("Invalid script directory")
    folder = root / "script" / name
    source = _read(folder, "analysis.py")
    try:
        data = _read(folder, "measurements.json")
    except FileNotFoundError:
        data = None
    if folder_name(source, data) != name:
        raise ValueError("The saved analysis changed")
    return bundle(source, data)


def sizes(root: Path, name: str) -> tuple[int, int]:
    """Estimate version sizes from pinned descriptors without reading the measurement bodies."""
    if not FOLDER.fullmatch(name):
        raise ValueError("Invalid script directory")
    result = {}
    for filename, limit in LIMITS.items():
        try:
            with open_owned_file(root / "script" / name / filename, settings.project_home_path) as stream:
                info = os.fstat(stream.fileno())
                if info.st_nlink != 1 or info.st_size > limit:
                    raise ValueError("Invalid analysis file")
                result[filename] = info.st_size
        except FileNotFoundError:
            if filename != "measurements.json":
                raise
    data = result.pop("measurements.json", 0)
    return sum(result.values()), data


def publish(root: Path, snapshot: Path, script: str) -> str:
    """Publish exact script bytes and a sanitized projection outside the task's saved inputs.

    Args:
        root: Authorized owner's completed task directory.
        snapshot: Private folder containing the current version's validated dataset.
        script: Successful Python source, never executed by this service.

    Returns:
        Project-relative path of the saved script.
    """
    data = measurements(json.loads((snapshot / "dataset.json").read_bytes()))
    return _install(root, bundle(script.encode(), data), snapshot.parent.parent)


def _install(root: Path, files: dict[str, bytes], staging: Path) -> str:
    name = folder_name(files["analysis.py"], files.get("measurements.json"))
    target = root / "script"
    home = settings.project_home_path
    # Create missing ancestors one component at a time through a pinned parent.
    current = home
    for part in target.relative_to(home).parts:
        with owned_directory(current, home) as parent, suppress(FileExistsError):
            os.mkdir(current / part if parent is None else part, 0o755, dir_fd=parent)
        current /= part
    with owned_directory(target, home) as parent:
        names = inventory(root)
        if name not in names:
            if len(names) >= MAX_SCRIPTS:
                raise ValueError("Project script limit reached")
            # Stage on the same project volume, outside the mutable IDE tree.
            with tempfile.TemporaryDirectory(dir=staging) as temp:
                stage = Path(temp)
                for filename, content in files.items():
                    path = stage / filename
                    path.write_bytes(content)
                    path.chmod(0o644)
                stage.chmod(0o755)
                try:
                    os.rename(stage, target / name if parent is None else name, dst_dir_fd=parent)
                except OSError:
                    # A concurrent cache hit can publish the same immutable directory.
                    if name not in inventory(root):
                        raise
    if any(_read(target / name, key) != value for key, value in files.items()):
        raise ValueError("An existing file conflicts with the analysis")
    return f"script/{name}/analysis.py"


@contextmanager
def preserve_for_execution(data: dict):
    """Restore imported scripts only after the execution container releases its workspace."""
    algorithm = ((data.get("run_args") or {}).get("evolution") or {}).get("type")
    if not data.get("run_dir") or data.get("resume_agent") or algorithm == "agent_ga":
        yield
        return
    home = settings.project_home_path
    root = Path(data["run_dir"])
    if root != home / f"code_user-{data.get('user_id')}" / str(data["task_id"]):
        yield
        return
    try:
        names = inventory(root)
    except (OSError, ValueError):
        names = []
    saved = []
    for name in names:
        with suppress(OSError, ValueError):
            saved.append(read_bundle(root, name))
    try:
        yield
    finally:
        for files in saved:
            try:
                _install(root, files, home)
            except (OSError, ValueError):
                logger.warning("Could not restore an analysis package for task {}", data["task_id"])
