"""Read the selected, immutable AutoDesign snapshots inside a Python analysis job."""

from __future__ import annotations

import base64
import difflib
import json
import os
import re
import signal
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

_OUTPUT = Path("/analysis/output")
_RUNTIME = Path("/analysis/runtime")
_HERE = Path(__file__).resolve().parent
_DATA = Path("/analysis/data") if _HERE == _RUNTIME else _HERE / "data"
_SECTIONS = ("candidates", "history", "islands", "checkpoints", "failures", "logs")
MAX_FILES = 12
MAX_FILE_BYTES = 2 * 1024**2
MAX_TOTAL_BYTES = 6 * 1024**2
MAX_TEXT = 4000
TIMEOUT_EXIT_CODE = 124
OUTPUT_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,90}\.(?:csv|json|txt|md|png)")


def _rows(records: list, as_frame: bool):
    if as_frame:
        import pandas as pd

        return pd.DataFrame(records)
    return records


class Experiment:
    """Access the measurements and selected files of one experiment version."""

    def __init__(self, root: Path) -> None:
        """Load the measured projection and file manifest without opening all artifacts."""
        self.root = root
        if root == _HERE and _HERE != _RUNTIME:
            path = root / "measurements.json"
            if not path.is_file():
                raise FileNotFoundError("Export the experiment with results to include measurements.json")
            self.data = json.loads(path.read_bytes())
            self.manifest = {"files": [], "partial": self.data["partial"], "portable": True}
            return
        self.data = json.loads((root / "dataset.json").read_bytes())
        self.manifest = json.loads((root / "manifest.json").read_bytes())

    @classmethod
    def current(cls) -> Experiment:
        """Return the selected experiment snapshot."""
        directory = _DATA / "current"
        return cls(directory if _HERE == _RUNTIME or directory.is_dir() else _HERE)

    @classmethod
    def comparison(cls) -> Experiment:
        """Return the optional comparison snapshot selected at launch."""
        root = _DATA / "comparison"
        if not root.is_dir():
            raise ValueError("Select a comparison task before calling Experiment.comparison()")
        return cls(root)

    def summary(self) -> dict:
        """Report run totals, snapshot coverage and the number of available rows."""
        return {
            **{k: v for k, v in self.data.items() if k not in _SECTIONS and k not in ("config", "population")},
            "counts": {key: len(self.data.get(key, [])) for key in _SECTIONS},
        }

    def config(self) -> dict:
        """Return the redacted task configuration supplied in the snapshot."""
        return self.data.get("config", {})

    def metadata(self) -> dict:
        """Return the manifest, including source paths and evidence revisions."""
        return self.manifest

    def candidates(self, *, as_frame: bool = False):
        """Return candidate measurements, retaining internal fitness and raw metrics separately."""
        return _rows(self.data.get("candidates", []), as_frame)

    def population(self) -> dict:
        """Return the dashboard's population distributions, or an empty mapping when unavailable."""
        return self.data.get("population", {})

    def evaluations(self, *, as_frame: bool = False):
        """Return one row per recorded candidate with raw metrics under metric.* columns."""
        records = [
            {
                "id": row["id"],
                "generation": row.get("generation"),
                "score": row.get("score"),
                "error": row.get("error"),
                **{f"metric.{name}": value for name, value in row.get("metrics", {}).items()},
            }
            for row in self.candidates()
        ]
        return _rows(records, as_frame)

    def best(self) -> dict | None:
        """Return the recorded best candidate when available, without inferring a winner."""
        return next((row for row in self.candidates() if row["id"] == self.data.get("best_id")), None)

    def history(self, *, as_frame: bool = False):
        """Return recorded generation statistics from the selected checkpoint."""
        return _rows(self.data.get("history", []), as_frame)

    def islands(self, *, as_frame: bool = False):
        """Return island statistics separately from global candidate measurements."""
        return _rows(self.data.get("islands", []), as_frame)

    def lineage(self, *, as_frame: bool = False):
        """Return parent-to-child edges without inventing missing ancestor records."""
        edges = [
            {"parent_id": parent, "child_id": row["id"]}
            for row in self.candidates()
            for parent in row.get("parent_ids", [])
        ]
        return _rows(edges, as_frame)

    def failures(self, *, as_frame: bool = False):
        """Return sanitized failure messages from the available evidence."""
        return _rows(self.data.get("failures", []), as_frame)

    def logs(self, *, as_frame: bool = False):
        """Return recorded log references for follow-up evidence inspection."""
        return _rows(self.data.get("logs", []), as_frame)

    def checkpoints(self, *, as_frame: bool = False):
        """Return the checkpoint index ordered by generation and timestamp, latest first."""
        return _rows(self.data.get("checkpoints", []), as_frame)

    def latest_checkpoint(self) -> dict:
        """Read the latest indexed checkpoint, refusing to silently substitute an older one."""
        if not self.checkpoints():
            raise FileNotFoundError("This experiment has no indexed checkpoint")
        with self.open(self.checkpoints()[0]["path"]) as stream:
            return json.load(stream)

    def files(self, area: str | None = None, *, as_frame: bool = False):
        """List the files actually available to this script."""
        items = self.manifest["files"]
        return _rows([entry for entry in items if area is None or entry["area"] == area], as_frame)

    def open(self, path: str, area: str = "run", mode: str = "r"):
        """Read a selected artifact as UTF-8 or binary data.

        Args:
            path: Relative file name from files().
            area: Either run or input.
            mode: Read-only mode, r or rb.

        Returns:
            A file handle for use with a context manager.
        """
        if area not in {"input", "run"} or mode not in {"r", "rb"}:
            raise ValueError("Use input or run with mode r or rb")
        if not any(entry["path"] == path for entry in self.files(area)):
            raise FileNotFoundError(f"Select this file in the analysis request: {area}/{path}")
        directory = self.root / area
        file = directory / path
        if file.resolve() != file or not file.is_relative_to(directory):
            raise ValueError("Invalid snapshot path")
        return file.open(mode, encoding="utf-8-sig" if mode == "r" else None)

    def code_diff(self, left: str, right: str, area: str = "run", *, other: Experiment | None = None) -> str:
        """Return a unified text diff, optionally comparing against a second snapshot."""
        with self.open(left, area) as first, (other or self).open(right, area) as second:
            return "".join(difflib.unified_diff(first.readlines(), second.readlines(), left, right))


def _capture(stream) -> bytes:
    """Keep long terminal output bounded and explicitly indicate omitted text."""
    stream.seek(0)
    value = stream.read(MAX_TEXT * 4 + 1).decode("utf-8", errors="replace")
    if len(value) > MAX_TEXT:
        marker = "\n[output truncated]"
        value = value[: MAX_TEXT - len(marker)] + marker
    return value.encode()


def _artifacts() -> dict[str, bytes]:
    """Collect flat regular files from the private output tmpfs, without following links."""
    files = {}
    remaining = MAX_TOTAL_BYTES
    with os.scandir(_OUTPUT) as entries:
        for entry in entries:
            if len(files) >= MAX_FILES or not OUTPUT_NAME.fullmatch(entry.name):
                raise ValueError("Use up to 12 flat CSV/JSON/TXT/MD/PNG files with short ASCII names")
            fd = os.open(entry.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ValueError("Only regular, unlinked output files are supported")
                data = stream.read(min(remaining, MAX_FILE_BYTES) + 1)
                if len(data) != info.st_size or len(data) > min(remaining, MAX_FILE_BYTES):
                    raise ValueError("Outputs must fit within 2 MiB each and 6 MiB total")
                files[entry.name] = data
                remaining -= len(data)
    return files


def _container_main() -> int:
    """Run only as the Docker entry point and deliver a bounded, flat response."""
    command = [
        sys.executable,
        "-I",
        "-B",
        "-u",
        "-c",
        'import runpy, sys; sys.path.insert(0, "/analysis/runtime"); '
        'runpy.run_path("/analysis/runtime/script.py", run_name="__main__")',
    ]
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        status = subprocess.run(command, cwd=_OUTPUT, stdin=subprocess.DEVNULL, stdout=out, stderr=err).returncode
        fields = {"stdout": _capture(out), "stderr": _capture(err)}
    if status == 0:
        try:
            fields.update(_artifacts())
        except (OSError, ValueError) as exc:
            fields["stderr"] = str(exc).encode()[:MAX_TEXT]
            status = 1
    # The host validates this data again, including the field names and byte budgets.
    with Path("/analysis/response").open("wb") as result:
        for key, data in fields.items():
            result.write(key.encode("ascii") + b"\t" + base64.b64encode(data) + b"\n")
    return status if status >= 0 else 128 - status


if __name__ == "__main__":
    # If the API disappears, exiting container PID 1 also terminates all descendants.
    # The host normally cancels first, with two seconds of grace before this deadline.
    signal.signal(signal.SIGALRM, lambda *_: os._exit(TIMEOUT_EXIT_CODE))
    signal.alarm(int(sys.argv[1]))
    sys.exit(_container_main())
