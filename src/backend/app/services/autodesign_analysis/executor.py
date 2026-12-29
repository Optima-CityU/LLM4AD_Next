"""Supervise an offline Python job with read-only task data and bounded results."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import shutil
import stat
import struct
import threading
import uuid
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from docker.errors import DockerException
from docker.types import LogConfig, Ulimit
from fastapi import HTTPException
from PIL import Image
from requests.exceptions import RequestException

from app.core.config import settings
from app.core.docker import get_docker_client
from app.services.autodesign_analysis import llm4ad_analysis as sdk
from app.services.container_runtime import (
    MANAGED_LABEL_KEY,
    MANAGED_LABEL_VALUE,
    ContainerHandle,
    ContainerJob,
    ContainerJobCallbacks,
    ContainerJobSpec,
    ContainerJobStatus,
)
from app.services.container_service import resolve_host_path

_MEMORY = 2 * 1024**3
_WIRE_BYTES = 9 * 1024**2
_JOB_LABEL = "llm4ad.analysis-job"
_ROLE = "autodesign-analysis"
_UNAVAILABLE = "The isolated analysis runner is unavailable. Check Docker and the configured analysis image."


class _AnalysisJob(ContainerJob):
    """Mount one private response file and keep all other writes in memory."""

    def _remove_stale(self) -> None:
        """Leave name collisions to Docker. Never delete another job by name."""

    def start(self) -> ContainerHandle:
        """Reclaim a container if Docker created it but failed to return a handle."""
        try:
            return super().start()
        except (DockerException, OSError, RequestException):
            # Docker can fail between create and start, before normal cleanup knows the ID.
            if self.handle is None:
                with suppress(DockerException, OSError, RequestException):
                    self._remove_incomplete_job()
            raise

    def _remove_incomplete_job(self) -> None:
        """Check the random name and an independent ownership token before removal by ID."""
        name = self.spec.name
        token = self.spec.labels.get(_JOB_LABEL, "")
        if not re.fullmatch(r"llm4ad-analysis-[0-9a-f]{32}", name) or not re.fullmatch(r"[0-9a-f]{32}", token):
            return
        container = self._client.containers.get(name)
        labels = container.labels or {}
        if (
            container.name == name
            and labels.get(MANAGED_LABEL_KEY) == MANAGED_LABEL_VALUE
            and labels.get("llm4ad.agent-role") == _ROLE
            and labels.get(_JOB_LABEL) == token
        ):
            container.remove(force=True, v=True)

    def _build_run_kwargs(self) -> dict:
        options = super()._build_run_kwargs()
        for mount in options["volumes"].values():
            mount["mode"] = "rw" if mount["bind"] == "/analysis/response" else "ro"
        # Clear the environment, including image defaults and Docker client proxies.
        options.update(
            entrypoint=[
                "/usr/bin/env",
                "-i",
                "PATH=/app/backend/.venv/bin:/usr/local/bin:/usr/bin:/bin",
                "HOME=/tmp",
                "MPLBACKEND=Agg",
                "OPENBLAS_NUM_THREADS=2",
                "OMP_NUM_THREADS=2",
                "POLARS_MAX_THREADS=2",
                "python",
            ],
            use_config_proxy=False,
            read_only=True,
            cap_drop=["ALL"],
            stop_signal="SIGKILL",
            pids_limit=128,
            memswap_limit=options["mem_limit"],
            ulimits=[
                Ulimit(name="fsize", soft=_WIRE_BYTES, hard=_WIRE_BYTES),
                Ulimit(name="nofile", soft=256, hard=256),
                Ulimit(name="core", soft=0, hard=0),
            ],
            tmpfs={
                "/tmp": "rw,noexec,nosuid,nodev,size=256m,mode=1777",
                "/analysis/output": "rw,noexec,nosuid,nodev,size=32m,mode=1777",
            },
            log_config=LogConfig(type="none"),
        )
        return options


def _image_id() -> str:
    """Pin the configured local image to an immutable ID without pulling code."""
    name = os.environ.get("AUTODESIGN_ANALYSIS_IMAGE") or settings.TASK_RUNNER_IMAGE
    try:
        image = get_docker_client().images.get(name)
        if image.attrs.get("Config", {}).get("Volumes"):
            raise HTTPException(503, "The analysis image must not declare writable volumes")
        return image.id
    except (DockerException, OSError, RequestException) as exc:
        raise HTTPException(503, _UNAVAILABLE) from exc


def environment_id() -> str:
    """Identify the image, Python helpers and execution policy for cached results."""
    digest = hashlib.sha256(_image_id().encode())
    for filename in (sdk.__file__, __file__):
        digest.update(Path(filename).read_bytes())
    return digest.hexdigest()


def _result(status: str, stderr: str, exit_code: int | None = None) -> dict:
    return {"status": status, "stdout": "", "stderr": stderr, "files": {}, "exit_code": exit_code}


def _validate_output(name: str, data: bytes) -> None:
    """Accept only previewable, bounded PNG images and UTF-8 text."""
    if name.endswith(".png"):
        with Image.open(io.BytesIO(data), formats=["PNG"]) as picture:
            if picture.width * picture.height > 16_000_000:
                raise ValueError("Oversized image")
            picture.verify()
    else:
        if b"\0" in data:
            raise ValueError("Binary content in text output")
        text = data.decode("utf-8-sig")
        if name.endswith(".json"):
            json.loads(text)


def _read_response(path: Path, exit_code: int) -> dict:
    """Validate every field from the untrusted process before returning any artifact."""
    result = _result("failed" if exit_code else "completed", "", exit_code)
    with path.open("rb") as stream:
        wire = stream.read(_WIRE_BYTES + 1)
    if not wire or len(wire) > _WIRE_BYTES or not wire.endswith(b"\n"):
        return _result("failed", "The analysis did not deliver a complete bounded response.", exit_code)
    try:
        remaining = sdk.MAX_TOTAL_BYTES
        lines = wire[:-1].split(b"\n", sdk.MAX_FILES + 2)
        if not 2 <= len(lines) <= sdk.MAX_FILES + 2:
            raise ValueError("Invalid record count")
        for index, line in enumerate(lines):
            key, encoded = line.split(b"\t", 1)
            name = key.decode("ascii")
            if index < 2:
                if name != ("stdout", "stderr")[index] or len(encoded) > sdk.MAX_TEXT * 6:
                    raise ValueError("Invalid stream")
                text = base64.b64decode(encoded, validate=True).decode("utf-8")
                if len(text) > sdk.MAX_TEXT:
                    raise ValueError("Overlong stream")
                result[name] = text.replace("\x00", "\ufffd")
                continue
            if not sdk.OUTPUT_NAME.fullmatch(name) or name in result["files"] or exit_code:
                raise ValueError("Invalid output name")
            data = base64.b64decode(encoded, validate=True)
            if len(data) > min(remaining, sdk.MAX_FILE_BYTES):
                raise ValueError("Output exceeds quota")
            remaining -= len(data)
            _validate_output(name, data)
            result["files"][name] = data
        return result
    except (ValueError, SyntaxError, OSError, RecursionError, Image.DecompressionBombError, struct.error):
        message = "Invalid or oversized analysis output. Check file names, encoding and format."
        return _result("failed", message, exit_code)


def _check_snapshot(snapshot: Path) -> None:
    """Refuse indirect mounts or special files even in supervisor-prepared snapshots."""
    if snapshot.resolve(strict=True) != snapshot.absolute() or not snapshot.is_dir():
        raise HTTPException(422, "Invalid analysis snapshot")
    for path in snapshot.rglob("*"):
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
            raise HTTPException(422, "Analysis snapshots may only contain regular, unlinked files")


def execute(snapshot: Path, script: str, timeout_seconds: int, cancelled: threading.Event | None = None) -> dict:
    """Execute a script in a disposable, resource-constrained Docker container.

    Args:
        snapshot: Private, sanitized server snapshot readable by UID 65534.
        script: Python code for this execution, never evaluated in the API process.
        timeout_seconds: Wall time for running the container, from 1 through 300.
        cancelled: Optional event set by the supervisor when the caller disconnects.

    Returns:
        Terminal status, exit code, captured stdout and stderr, and validated output bytes.

    Raises:
        HTTPException: If a constraint is invalid or the isolated runner is unavailable.
    """
    if type(timeout_seconds) is not int or not 1 <= timeout_seconds <= 300:
        raise HTTPException(422, "Analysis timeout must be between 1 and 300 seconds")
    if not isinstance(script, str) or not script.strip() or len(script.encode("utf-8")) > 64 * 1024:
        raise HTTPException(422, "Supply a nonempty Python script up to 64 KiB")
    if cancelled is not None and cancelled.is_set():
        return _result("cancelled", "Analysis cancelled.")
    try:
        _check_snapshot(snapshot)
        image = _image_id()
        with TemporaryDirectory(prefix=".analysis-job-", dir=snapshot.parent) as directory:
            root = Path(directory)
            runtime = root / "runtime"
            runtime.mkdir()
            runtime.chmod(0o755)
            shutil.copyfile(sdk.__file__, runtime / "llm4ad_analysis.py")
            (runtime / "script.py").write_text(script, encoding="utf-8")
            for file in runtime.iterdir():
                file.chmod(0o444)
            response = root / "response"
            response.touch(exist_ok=False)
            response.chmod(0o666)
            spec = ContainerJobSpec(
                name=f"llm4ad-analysis-{uuid.uuid4().hex}",
                image=image,
                command=["-I", "-B", "/analysis/runtime/llm4ad_analysis.py", str(timeout_seconds + 2)],
                mounts={
                    resolve_host_path(str(snapshot.absolute())): "/analysis/data",
                    resolve_host_path(str(runtime.absolute())): "/analysis/runtime",
                    resolve_host_path(str(response.absolute())): "/analysis/response",
                },
                network="none",
                user="65534:65534",
                mem_limit=str(_MEMORY),
                nano_cpus=2_000_000_000,
                timeout=timeout_seconds,
                labels={"llm4ad.agent-role": _ROLE, _JOB_LABEL: uuid.uuid4().hex},
            )
            callbacks = ContainerJobCallbacks(check_cancelled=cancelled.is_set if cancelled is not None else None)
            outcome = _AnalysisJob(spec, callbacks).run(poll_interval=0.2)
            if outcome.status == ContainerJobStatus.TIMED_OUT or (
                outcome.exit_code == sdk.TIMEOUT_EXIT_CODE and response.stat().st_size == 0
            ):
                return _result("timed_out", "Analysis exceeded its time limit.")
            if outcome.status == ContainerJobStatus.CANCELLED or (cancelled is not None and cancelled.is_set()):
                return _result("cancelled", "Analysis cancelled.")
            if outcome.status == ContainerJobStatus.OOM:
                return _result("failed", "Analysis exceeded its memory limit.", outcome.exit_code)
            if outcome.exit_code < 0:
                raise HTTPException(503, _UNAVAILABLE)
            return _read_response(response, outcome.exit_code)
    except (DockerException, OSError, RequestException) as exc:
        raise HTTPException(503, _UNAVAILABLE) from exc
