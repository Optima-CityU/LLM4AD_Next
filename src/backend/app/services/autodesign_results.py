"""Bounded, read-only views of one authorized AutoDesign execution and its evidence."""

from __future__ import annotations

import ast
import hashlib
import json
import math
import os
import re
import uuid
from contextlib import closing
from fnmatch import fnmatchcase
from itertools import islice
from pathlib import Path, PurePosixPath
from typing import Any

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import HTTPException
from llm4ad.evaluator.records import open_owned_file, owned_directory
from llm4ad.remote.contracts import EvaluationContract
from redis.exceptions import RedisError
from sqlalchemy import Text, cast, func
from sqlmodel import Session, select

from app import models
from app.core import redis
from app.core.config import settings
from app.services import autodesign_service as design

_RUN = "llm4ad/run"
_MAX_FILE = 4 * 1024 * 1024
_MAX_BYTES = 24 * 1024 * 1024
_MAX_CANDIDATES = 256
_MAX_INPUTS = 96
_MAX_LOG = 128 * 1024
_MAX_METRICS = 64
_VISUALIZATION = re.compile(r"_raw_\d+_\d+\.json$")
_STORAGE_ERRORS = (BotoCoreError, ClientError, OSError, KeyError)
_SECRET = re.compile(
    r"(?i)password|passwd|secret|credential|(?:private|api|access)[-_ ]?key|authorization|cookie|signature|"
    r"(?:access|refresh|session|bearer|auth)[-_ ]?token|[?&](?:token|key|sig)=|(?:\b|_)token(?:$|[\x22']?\s*[:=])|"
    r"\b(?:Bearer|Basic)\s+\S|\b(?:sk-|gh[pousr]_)[a-z0-9_-]{8,}|\beyJ[a-z0-9_-]+\.|\bAKIA[A-Z0-9]{16}\b|"
    r"-----BEGIN |://[^/\s]*@"
)


def _mapping(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _number(value: Any) -> float | int | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        try:
            if math.isfinite(value):
                return value
        except OverflowError:
            pass
    return None


def _label(value: Any, limit: int = 128) -> bool:
    """Keep identifiers exact, never replace part of an identifier with a mask."""
    return (
        isinstance(value, str)
        and 0 < len(value) <= limit
        and value.isprintable()
        and value.strip() == value
        and value not in {"__proto__", "constructor", "prototype"}
        and not _SECRET.search(value)
    )


def _message(value: Any) -> str:
    """Only expose a compact diagnostic, excluding stack traces and sensitive suffixes."""
    if not isinstance(value, str):
        return ""
    line = value[:1024].strip().split("\n", 1)[0]
    match = _SECRET.search(line)
    if match:
        line = line[: match.start()] + "[redacted]"
    return design._redact_text(line).encode("utf-8", "replace").decode()[:320]


def _safe_path(name: Any) -> bool:
    return (
        _label(name, 512)
        and "\\" not in name
        and ":" not in name
        and all(
            part and (not part.startswith(".") or part in {".gitignore", ".dockerignore"}) for part in name.split("/")
        )
        and design._visible(name)
        and not name.lower().endswith((".pem", ".key", ".p12", ".pfx"))
    )


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read_local(root: Path, name: str, limit: int = _MAX_FILE) -> bytes:
    """Pin every directory from the trusted runner home, including the task directory."""
    with open_owned_file(root / name, settings.project_home_path) as stream:
        stat = os.fstat(stream.fileno())
        if stat.st_nlink != 1:
            raise HTTPException(403, "Linked evidence is not supported")
        size = stat.st_size
        if size > limit:
            raise HTTPException(413, "Artifact exceeds the analysis read limit")
        data = stream.read(limit + 1)
        if len(data) != size or os.fstat(stream.fileno()).st_mtime_ns != stat.st_mtime_ns:
            raise HTTPException(409, "Artifact changed while reading")
        return data


def _input_keys(task: models.Task) -> dict[str, str]:
    """Mirror the task file browser's single-upload-root stripping on one bounded page."""
    if not task.input_data_path:
        return {}
    prefix = task.input_data_path.rstrip("/") + "/"
    if not prefix.startswith(f"tasks/{task.id}/"):
        raise HTTPException(403, "Invalid task input namespace")
    store = design.storage
    if hasattr(store, "client"):
        page = store.client.list_objects_v2(Bucket=store.default_bucket, Prefix=prefix, MaxKeys=1000)
        if page.get("IsTruncated"):
            raise HTTPException(413, "Input inventory exceeds the analysis limit")
        keys = [item["Key"] for item in page.get("Contents", [])]
    else:
        keys = store.list_objects(prefix)
    if len(keys) > 1000:
        raise HTTPException(413, "Input inventory exceeds the analysis limit")
    names = [key[len(prefix) :] for key in keys if key.startswith(prefix) and not key.endswith("/")]
    strip = len({name.partition("/")[0] for name in names}) == 1 and all("/" in name for name in names)
    return {
        name.split("/", 1)[1] if strip else name: prefix + name
        for name in names
        if not name.endswith((".gitkeep", ".placeholder"))
    }


def _read_input(key: str, limit: int) -> bytes:
    """Stop streaming at the limit and close the object body on every exit."""
    store = design.storage
    if hasattr(store, "iter_download"):
        data = bytearray()
        with closing(store.iter_download(key)) as chunks:
            for chunk in chunks:
                if len(data) + len(chunk) > limit:
                    raise HTTPException(413, "Task input exceeds the analysis read limit")
                data.extend(chunk)
        return bytes(data)
    data = store.download(key)
    if len(data) > limit:
        raise HTTPException(413, "Task input exceeds the analysis read limit")
    return data


def _check_field(record: dict, field: str) -> bool:
    """Accept exact nested JSON paths and direct metric names from the candidate view."""
    if not _label(field, 256):
        return False
    evaluation = _mapping(record.get("evaluation"))
    for source in (
        record,
        evaluation,
        _mapping(evaluation.get("metrics")),
        _mapping(record.get("metrics")),
        _mapping(_profile(record).get("monitor_metrics")),
    ):
        if field in source:
            return True
        value = source
        for key in field.split("."):
            if isinstance(value, dict) and key in value:
                value = value[key]
            elif isinstance(value, list) and re.fullmatch(r"0|[1-9][0-9]{0,8}", key) and int(key) < len(value):
                value = value[int(key)]
            else:
                break
        else:
            return True
    return False


def verified_evidence(
    db: Session, current_user: models.User, workspace_id: uuid.UUID, task_id: uuid.UUID | None, reference: dict
) -> dict:
    """Bind a publication reference to an exact, readable file in the selected version.

    Args:
        db: Request database session.
        current_user: Authenticated workspace owner.
        workspace_id: AutoDesign runtime workspace.
        task_id: Selected experiment, defaulting to the session's bound task.
        reference: File, optional inclusive line bounds and optional JSON identity.

    Returns:
        A new DesignEvidence mapping with the original file's SHA-256 revision.

    Raises:
        HTTPException: If the task, file, revision, range or JSON identity is invalid.
    """
    session, _ = design._owned(db, current_user, workspace_id)
    task = design._scoped_task(db, current_user, session, task_id)
    keys = {"area", "path", "revision", "start_line", "end_line", "candidate_id", "field", "stale"}
    if not isinstance(reference, dict) or reference.keys() - keys:
        raise HTTPException(422, "Invalid evidence fields")
    area, path = reference.get("area"), reference.get("path")
    if area not in ("run", "input") or not _safe_path(path):
        raise HTTPException(422, "Invalid evidence location")
    if reference.get("stale", False) is not False:
        raise HTTPException(409, "Stale evidence cannot be published")
    try:
        if area == "input":
            data = _read_input(_input_keys(task)[path], _MAX_FILE)
        else:
            data = _read_local(design._run_root(db, task), path)
        text = data.decode("utf-8-sig")
    except (ValueError, *_STORAGE_ERRORS) as exc:
        raise HTTPException(404, "Evidence file is unavailable") from exc
    revision = _sha(data)
    if reference.get("revision", revision) != revision:
        raise HTTPException(409, "Evidence changed; read the current revision")
    if not text or "\0" in text:
        raise HTTPException(422, "Evidence must be a nonempty UTF-8 text file")
    if "start_line" in reference or "end_line" in reference:
        count = len(text.splitlines())
        first, last = reference.get("start_line", 1), reference.get("end_line", count)
        if type(first) is not int or type(last) is not int or not 1 <= first <= last <= count:
            raise HTTPException(422, "Evidence range is outside the file")
    if "candidate_id" in reference or "field" in reference:
        try:
            record = _mapping(json.loads(text))
        except (ValueError, RecursionError) as exc:
            raise HTTPException(422, "Structured evidence requires a JSON record") from exc
        if "candidate_id" in reference:
            candidate = reference["candidate_id"]
            if (
                area != "run"
                or not re.fullmatch(r"llm4ad/run/(generated/[^/]+\.json|best/(pareto/\d+/)?metadata\.json)", path)
                or _VISUALIZATION.search(path)
                or not _label(candidate)
                or record.get("id") != candidate
            ):
                raise HTTPException(422, "Candidate does not match this record")
        if "field" in reference and not _check_field(record, reference["field"]):
            raise HTTPException(422, "Evidence field does not exist")
    return {**reference, "revision": revision}


def _metrics(raw: Any) -> dict:
    """Exclude bools, failure sentinels and unbounded or sensitive metric names."""
    return {
        key: value
        for key, value in islice(_mapping(raw).items(), _MAX_METRICS)
        if _label(key) and _number(value) is not None
    }


def _profile(record: dict) -> dict:
    """Read only the active profile, never substitute another fidelity's diagnostics."""
    custom = _mapping(record.get("custom_metadata"))
    profile = custom.get("evaluation_profile", "standard")
    profiles = _mapping(custom.get("evaluation_profiles"))
    if profiles:
        return _mapping(profiles.get(profile)) if isinstance(profile, str) else {}
    return _mapping(custom.get("evaluation_result"))


def _declared_metrics(source: bytes, class_name: str) -> list[dict]:
    """Read literal Metric declarations without importing or executing user code."""
    if len(source) > 256 * 1024:
        return []
    try:
        tree = ast.parse(source.decode("utf-8-sig"))
    except (SyntaxError, ValueError, RecursionError):
        return []
    result = []
    for node in tree.body:
        if not isinstance(node, ast.ClassDef) or node.name != class_name:
            continue
        for member in node.body:
            if not isinstance(member, ast.FunctionDef) or member.name != "metrics":
                continue
            body = member.body[-1]
            if not isinstance(body, ast.Return) or not isinstance(body.value, (ast.List, ast.Tuple)):
                continue
            for call in body.value.elts[:_MAX_METRICS]:
                if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name) or call.func.id != "Metric":
                    continue
                fields = {kw.arg: kw.value for kw in call.keywords}
                name = fields.get("name")
                direction = fields.get("type")
                if (
                    isinstance(direction, ast.Attribute)
                    and isinstance(direction.value, ast.Name)
                    and direction.value.id == "MetricType"
                ):
                    kind = direction.attr.lower()
                elif isinstance(direction, ast.Constant):
                    kind = direction.value
                else:
                    kind = "maximize" if direction is None and None not in fields else None
                if isinstance(name, ast.Constant):
                    result.append({"name": name.value, "type": kind})
    return result


def _describe_metrics(result: dict, evaluator: dict, declared: list[dict]) -> None:
    """Use evaluator declarations, never guess optimization direction from a name."""
    directions, units = {}, {}
    kinds = {"minimize": "min", "maximize": "max", "min": "min", "max": "max"}
    for declarations in (
        evaluator.get("metrics"),
        evaluator.get("metric_patterns"),
        _mapping(evaluator.get("contract")).get("metrics"),
        declared,
    ):
        if not isinstance(declarations, list):
            continue
        for definition in declarations[:_MAX_METRICS]:
            item = _mapping(definition)
            name = item.get("name")
            if not _label(name):
                continue
            kind = item.get("type", item.get("direction"))
            if isinstance(kind, str) and kind in kinds:
                directions[name] = kinds[kind]
            elif kind is None and "type" not in item and evaluator.get("type") in ("solver", "remote", "executable"):
                directions[name] = "max"
            if _label(item.get("unit"), 24):
                units[name] = item["unit"]
    keys = {key for row in result["candidates"] for key in row["metrics"]}
    keys.update(item["metric"] for item in result.get("population", {}).get("metrics", []) if item["metric"])
    for key in sorted(keys):
        suffix = key.rpartition("_")[2]
        if "_" in key and suffix in {
            "ms",
            "ns",
            "us",
            "s",
            "seconds",
            "bytes",
            "MB",
            "GB",
            "MiB",
            "GiB",
            "dB",
            "db",
        }:
            units.setdefault(key, "dB" if suffix == "db" else suffix)
    result.update(directions=directions, units=units)


def _matches(path: PurePosixPath, pattern: str) -> bool:
    """Match a complete package path, including zero or more directories for **."""
    positions = [0]
    for part in PurePosixPath(pattern).parts:
        if not positions:
            return False
        if part == "**":
            positions = list(range(positions[0], len(path.parts) + 1))
        else:
            positions = [i + 1 for i in positions if i < len(path.parts) and fnmatchcase(path.parts[i], part)]
    return len(path.parts) in positions


def _dataset_names(dataset: dict, files: dict[str, str]) -> list[str]:
    """Resolve packaged instances only, preserving explicit duplicates and ordering."""
    mode = dataset.get("mode", "files")
    if mode == "files":
        names = dataset.get("files")
        if not isinstance(names, list) or len(names) > 1000 or not all(isinstance(name, str) for name in names):
            return []
        names = [PurePosixPath(name).as_posix() for name in names]
        return names if all(name in files for name in names) else []
    base = dataset.get("path") or "."
    if not isinstance(base, str) or (mode == "directory" and not dataset.get("path")):
        return []
    pattern = dataset.get("pattern")
    if mode == "glob" and (not isinstance(pattern, str) or not pattern or len(pattern) > 512):
        return []
    names = []
    for name in files:
        path = PurePosixPath(name)
        if not path.is_relative_to(base):
            continue
        relative = path.relative_to(base)
        if mode == "directory" and (dataset.get("recursive", True) or len(relative.parts) == 1):
            names.append(name)
        elif mode == "glob" and _matches(relative, pattern):
            names.append(name)
    return sorted(names)


def _baseline(report: dict, task: models.Task, files: dict, instances: list[str]) -> dict:
    """Apply the dispatcher's arithmetic mean only to an exact successful local check."""
    samples = report.get("samples")
    if (
        not instances
        or report.get("status") != "passed"
        or report.get("empty_candidate_rejected") is False
        or report.get("source_task_id") != str(task.id)
        or report.get("source_task_revision") != design._task_source_revision(task)
        or report.get("files_sha256") != files
        or report.get("verification_scope") != "baseline_in_copied_candidate_directory"
        or not isinstance(samples, list)
        or len(samples) != len(instances)
    ):
        return {}
    rows = []
    for path, sample in zip(instances, samples, strict=True):
        if (
            not isinstance(sample, dict)
            or sample.get("path") != path
            or _number(sample.get("score")) is None
            or sample.get("success") is False
            or sample.get("error")
            or sample.get("error_message")
        ):
            return {}
        metrics = _metrics(sample.get("metrics"))
        if not metrics or metrics.keys() != _mapping(sample.get("metrics")).keys():
            return {}
        rows.append(metrics)
    if any(row.keys() != rows[0].keys() for row in rows):
        return {}
    return _metrics({key: sum(row[key] / len(rows) for row in rows) for key in rows[0]})


def _comparison(
    result: dict,
    task: models.Task,
    session: models.AutoDesignSession,
    profile: str | None,
    *,
    verify_basis: bool = True,
) -> None:
    """Fingerprint the actual files and evaluation configuration, never storage prefixes."""
    evaluator = _mapping((task.input_args or {}).get("evaluator"))
    result["basis"] = None
    declared = []
    try:
        if not evaluator:
            return
        kind = evaluator.get("type", "custom")
        spec = evaluator.get("adapter" if kind == "solver" else "module")
        module, _, class_name = spec.partition(":") if isinstance(spec, str) else ("", "", "")
        module = PurePosixPath(module).as_posix()
        # Ordinary summaries need only the evaluator's literal metric declarations.
        if not verify_basis:
            if kind == "custom" and _safe_path(module) and class_name:
                key = _input_keys(task).get(module)
                if key:
                    declared = _declared_metrics(_read_input(key, 256 * 1024), class_name)
            return
        keys = _input_keys(task)
        if not keys or len(keys) > _MAX_INPUTS:
            return
        if kind in ("custom", "solver") and (module not in keys or not class_name):
            return
        if kind == "remote":
            EvaluationContract.model_validate(evaluator.get("contract"))
        elif kind not in ("solver", "custom", "executable") or (
            kind == "executable" and not evaluator.get("executable")
        ):
            return
        files = {}
        remaining = _MAX_BYTES
        for name, key in keys.items():
            if not _safe_path(name):
                return
            data = _read_input(key, remaining)
            remaining -= len(data)
            files[name] = _sha(data)
            if name == module and kind == "custom":
                declared = _declared_metrics(data, class_name)
        instances = _dataset_names(_mapping(evaluator.get("dataset")), files)
        if not profile or (kind != "remote" and not instances):
            return
        config = {
            key: value for key, value in task.input_args.items() if key not in {"run_id", "project_name", "base_dir"}
        }
        comparison = {"config": design._redact(config), "inputs": files, "evaluation_profile": profile}
        result["basis"] = _sha(json.dumps(comparison, sort_keys=True, allow_nan=False).encode())
        if profile == "standard" and kind != "remote":
            baseline = _baseline(_mapping(session.validation_report), task, files, instances)
            if baseline:
                result["baseline"] = baseline
    except (HTTPException, ValueError, TypeError, RecursionError, *_STORAGE_ERRORS):
        # The run stays inspectable if its canonical inputs cannot be verified.
        return
    finally:
        _describe_metrics(result, evaluator, declared)


class _Run:
    """Read a single execution, reserving capacity for best and Pareto exports first."""

    def __init__(self, root: Path, *, candidate_limit: int | None = None):
        self.root = root
        self.candidate_limit = candidate_limit or _MAX_CANDIDATES
        self.remaining = _MAX_BYTES
        self.candidates: dict[str, dict] = {}
        self.profiles: dict[str, str | None] = {}
        self.failures: list[str] = []
        self.logs: list[dict] = []
        self.total = 0
        self.duration = None
        self.best_id = None
        self.best_evidence = None
        self.summary_fields = {}
        self.partial = False
        self.saved_history: tuple[list, dict] | None = None

    def _read(self, name: str) -> tuple[str, dict] | None:
        """Keep evidence and parsed measurements tied to the same bytes."""
        if name != ".final_state.json" and not _safe_path(name):
            self.partial = True
            return None
        try:
            raw = _read_local(self.root, name, min(self.remaining, _MAX_FILE))
            self.remaining -= len(raw)
            text = raw.decode("utf-8-sig")
            if text and "\0" not in text:
                return text, {"area": "run", "path": name, "revision": _sha(raw)}
        except FileNotFoundError:
            return None
        except (HTTPException, OSError, ValueError):
            pass
        self.partial = True
        return None

    def _entries(self, name: str, limit: int) -> list[tuple[str, str]]:
        """Inspect a bounded directory without following links, including the root."""
        items = []
        path = self.root / name
        try:
            with (
                owned_directory(path, settings.project_home_path) as directory,
                os.scandir(directory if directory is not None else path) as entries,
            ):
                for index, item in enumerate(entries):
                    if index >= limit:
                        self.partial = True
                        break
                    if item.is_file(follow_symlinks=False):
                        kind = "file"
                    elif item.is_dir(follow_symlinks=False):
                        kind = "directory"
                    else:
                        kind = "unsafe"
                    items.append((item.name, kind))
        except FileNotFoundError:
            return []
        except (OSError, ValueError):
            self.partial = True
        return sorted(items)

    def _best_code(self) -> bool:
        """Check the same directory used for best-seeded children, including nested files."""
        pending = [f"{_RUN}/best/code"]
        remaining = 512
        found = False
        while pending:
            directory = pending.pop()
            for name, kind in self._entries(directory, remaining + 1):
                remaining -= 1
                path = f"{directory}/{name}"
                if remaining < 0 or kind == "unsafe" or not _safe_path(path):
                    return False
                if kind == "directory":
                    pending.append(path)
                else:
                    found = True
        return found

    def _error(self, value: Any) -> None:
        """Deduplicate sanitized failure messages from files and task events."""
        if isinstance(value, str) and value.lstrip().startswith("{"):
            try:
                event = _mapping(json.loads(value))
            except (ValueError, RecursionError):
                return
            value = event.get("error_message") or event.get("message")
        message = _message(value)
        if message and message not in self.failures and len(self.failures) < 20:
            self.failures.append(message)

    def _candidate(self, record: dict, evidence: dict | None = None, *, fallback="", pareto=False) -> str | None:
        """Merge by real algorithm ID, excluding scores from failed and unevaluated rows."""
        key = record.get("id") or fallback
        if not _label(key):
            self.partial = True
            return None
        previous = self.candidates.get(key)
        if previous:
            if pareto:
                previous["pareto"] = True
            if previous["score"] is not None or previous["error"]:
                return key
        elif len(self.candidates) >= self.candidate_limit:
            self.partial = True
            if key != self.best_id:
                return None
            removed, _ = self.candidates.popitem()
            self.profiles.pop(removed, None)

        details = _profile(record)
        evaluation = _mapping(record.get("evaluation", record if "score" in record or "metrics" in record else details))
        error = record.get("evaluation_failure") or evaluation.get("error") or evaluation.get("error_message")
        if not evaluation:
            error = error or details.get("error") or details.get("error_message")
        outcome = evaluation or details
        if outcome.get("success") is False or outcome.get("status") == "failed":
            error = error or "Evaluation failed"
        score = None if error else _number(evaluation.get("score"))
        profile = _mapping(record.get("custom_metadata")).get("evaluation_profile", "standard")
        metadata = _mapping(details.get("metadata"))
        if metadata.get("successful_instances", metadata.get("num_instances")) != metadata.get("num_instances"):
            profile = None
            self.partial = True
        self.profiles[key] = profile if profile in ("standard", "elite") else None
        metrics = _metrics(evaluation.get("metrics"))
        if len(_mapping(evaluation.get("metrics"))) > len(metrics):
            self.partial = True
        for name, value in _metrics(evaluation.get("monitor_metrics", details.get("monitor_metrics"))).items():
            if len(metrics) >= _MAX_METRICS:
                self.partial = True
                break
            metrics.setdefault(name, value)
        parents = record.get("parent_ids")
        generation = record.get("generation")
        row = {
            "id": key,
            "name": _message(record.get("name"))[:160] or key,
            "generation": generation if type(generation) is int and 0 <= generation <= 2**53 - 1 else None,
            "score": score,
            "metrics": metrics,
            "error": (_message(error) or "Evaluation failed") if error else None,
            "parent_ids": [parent for parent in parents[:32] if _label(parent)] if isinstance(parents, list) else [],
            "pareto": pareto or bool(previous and previous["pareto"]),
        }
        island = record.get("island_id")
        if type(island) is int and 0 <= island < 2**53:
            row["island_id"] = island
        if evidence:
            row["evidence"] = {**evidence, "candidate_id": key}
        self.candidates[key] = row
        return key

    def _record(self, name: str, *, best=False, pareto=False) -> None:
        """Parse a runner-owned Algorithm or BestExporter JSON file."""
        read = self._read(name)
        if not read:
            return
        text, evidence = read
        try:
            record = _mapping(json.loads(text))
        except (ValueError, RecursionError):
            self.partial = True
            return
        key = self._candidate(record, evidence, pareto=pareto)
        if best and key and self.candidates[key]["score"] is not None:
            self.best_id = key
            self.best_evidence = self.candidates[key]["evidence"]

    def _state(self, state: dict) -> None:
        """Only use elapsed times and counts actually recorded by the runner."""
        total = state.get("total_evaluations")
        if type(total) is int and 0 <= total <= 2**53 - 1:
            self.total = max(total, self.total)
        duration = _number(state.get("duration_seconds"))
        start, end = _number(state.get("start_time")), _number(state.get("end_time"))
        if duration is None and start is not None and end is not None:
            duration = _number(end - start)
        if self.duration is None and duration is not None and duration >= 0:
            self.duration = duration

    def _summary(self) -> None:
        """Read the exporter summary and state without exposing run configuration."""
        read = self._read(f"{_RUN}/best/summary.txt")
        if read:
            text, evidence = read
            fields = {}
            for line in islice(text.splitlines(), 16):
                name, _, value = line.partition(":")
                if name in {"Best id", "Best score", "Best generation", "Total evaluations", "Duration (s)"}:
                    fields[name] = value.strip()
            try:
                self._state(
                    {
                        "total_evaluations": int(fields.get("Total evaluations", 0)),
                        "duration_seconds": float(fields.get("Duration (s)", -1)),
                    }
                )
            except ValueError:
                self.partial = True
            if not self.best_id and _label(fields.get("Best id")):
                self.best_id, self.best_evidence = fields["Best id"], evidence
                self.summary_fields = fields
        state = self._read(f"{_RUN}/state/evolution_state.json") or self._read(".final_state.json")
        if state:
            try:
                record = _mapping(json.loads(state[0]))
                self._state(record)
                if isinstance(record.get("metrics_history"), list) and _safe_path(state[1]["path"]):
                    self.saved_history = record["metrics_history"], state[1]
            except (ValueError, RecursionError):
                self.partial = True

    def _files(self) -> None:
        """Reserve read capacity for the winning algorithm and Pareto membership."""
        self._record(f"{_RUN}/best/metadata.json", best=True)
        self._summary()
        for index, kind in self._entries(f"{_RUN}/best/pareto", _MAX_CANDIDATES):
            if kind == "directory" and index.isdecimal():
                self._record(f"{_RUN}/best/pareto/{index}/metadata.json", pareto=True)
        for name, kind in self._entries(f"{_RUN}/logs", 24):
            if kind == "file" and name.endswith((".log", ".txt", ".jsonl")):
                read = self._read(f"{_RUN}/logs/{name}")
                if read:
                    text, evidence = read
                    for i, line in enumerate(text.splitlines(), 1):
                        if re.search(r"\b(ERROR|CRITICAL|FATAL|Traceback)\b", line):
                            evidence.update(start_line=i, end_line=i)
                            self._error(line)
                            break
                    self.logs.append(evidence)
        for name, kind in self._entries(f"{_RUN}/generated", 4 * self.candidate_limit):
            if kind == "file" and name.endswith(".json") and not _VISUALIZATION.search(name):
                if len(self.candidates) >= self.candidate_limit or self.remaining <= 0:
                    self.partial = True
                    break
                self._record(f"{_RUN}/generated/{name}")

    def _event(self, event: dict, fallback: str) -> None:
        """Extract public measurements from one container or worker event."""
        kind = event.get("type")
        record = _mapping(event.get("data"))
        if kind == "generated":
            if record:
                self._candidate(record, fallback=fallback)
            else:
                self.partial = True
        elif kind in ("final_state", "summary"):
            self._state(record)
        elif kind in ("error", "stderr", "failed") or event.get("level") in ("ERROR", "CRITICAL", "FATAL"):
            self._error(
                event.get("message")
                or event.get("error_message")
                or record.get("error_message")
                or record.get("error_type")
            )

    def _events(self, db: Session, task: models.Task) -> None:
        """Use bounded live stream reads and indexed, size-limited persisted rows."""
        if task.status in (models.TaskStatus.RUNNING, models.TaskStatus.PENDING):
            self.partial = True
            try:
                entries = redis.get_sync_redis().xrevrange(redis.task_logs_key(task.id), count=128)
                for key, fields in entries:
                    raw = fields.get("data")
                    if raw and len(raw) <= _MAX_LOG:
                        try:
                            self._event(_mapping(json.loads(raw)), f"event-{key}")
                        except (ValueError, RecursionError):
                            continue
            except (RedisError, OSError):
                pass

        log = models.TaskLog
        query = (
            select(
                log.id,
                log.type,
                log.level,
                func.substr(log.message, 1, 1024),
                func.substr(cast(log.data, Text), 1, _MAX_LOG + 1),
            )
            .where(log.task_id == task.id)
            .order_by(log.timestamp.desc(), log.created_time.desc(), log.id.desc())
        )
        for condition, cap in (
            (log.type == "generated", self.candidate_limit),
            (log.type.in_(("final_state", "summary")), 2),
            (log.type.in_(("error", "failed", "stderr")) | log.level.in_(("ERROR", "CRITICAL", "FATAL")), 20),
        ):
            statement = query.where(condition).limit(cap + 1).execution_options(yield_per=64)
            remaining = _MAX_BYTES
            for index, (key, kind, level, message, raw) in enumerate(db.exec(statement)):
                if index == cap:
                    self.partial = True
                    break
                remaining -= len(raw.encode()) if raw else 0
                if remaining < 0:
                    self.partial = True
                    break
                if raw and len(raw) > _MAX_LOG:
                    self.partial = True
                    continue
                try:
                    payload = _mapping(json.loads(raw)) if raw else {}
                except (ValueError, RecursionError):
                    self.partial = True
                    continue
                self._event(
                    {"type": kind, "level": level, "message": message, "data": payload.get("data", payload)},
                    f"log-{key}",
                )

    def collect(self, db: Session, task: models.Task) -> dict:
        """Return the measured rows in generation order, preserving unknown outcomes."""
        # Legacy copies may have inherited logs even before the child has run.
        started = task.status != models.TaskStatus.UNINITIALIZED
        if started:
            self._files()
            self._events(db, task)
        if self.best_id and self.best_id not in self.candidates:
            try:
                self._candidate(
                    {
                        "id": self.best_id,
                        "score": float(self.summary_fields["Best score"]),
                        "generation": int(self.summary_fields.get("Best generation", -1)),
                    }
                )
                if self.best_id in self.candidates:
                    self.candidates[self.best_id]["evidence"] = self.best_evidence
            except (KeyError, ValueError):
                self.partial = True
        if self.best_id and self.candidates.get(self.best_id, {}).get("score") is None:
            self.best_id = None
            self.partial = True
        code = started and self._best_code()
        rows = sorted(
            self.candidates.values(), key=lambda row: (row["generation"] is None, row["generation"], row["id"])
        )
        result = {
            "candidates": rows,
            "best_id": self.best_id,
            "has_best_code": code,
            "duration_seconds": self.duration,
            "total": max(len(rows), self.total),
            "successful": sum(not row["error"] and (row["score"] is not None or bool(row["metrics"])) for row in rows),
            "partial": self.partial
            or self.total > len(rows)
            or any(row["score"] is None and not row["error"] for row in rows),
            "failures": self.failures,
            "logs": self.logs,
        }
        if self.best_evidence:
            result["best_evidence"] = self.best_evidence
        return result


def get_results(db: Session, current_user: models.User, workspace_id: uuid.UUID, task_id: uuid.UUID | None) -> dict:
    """Project real measurements for an authorized experiment without running or mutating it.

    Args:
        db: Request database session.
        current_user: Authenticated owner of the AutoDesign workspace.
        workspace_id: Runtime workspace that scopes available experiments.
        task_id: Exact selected task, defaulting to the bound version.

    Returns:
        DesignResults with bounded candidates, inspectable evidence and comparison metadata.

    Raises:
        HTTPException: If the requested workspace or task cannot be read.
    """
    from app.services.autodesign_analysis.queries import AnalysisRun

    session, _ = design._owned(db, current_user, workspace_id)
    task = design._scoped_task(db, current_user, session, task_id)
    run = AnalysisRun(design._run_root(db, task), with_population=True, checkpoint_winner=False)
    result = run.collect(db, task)
    _comparison(result, task, session, run.profiles.get(run.best_id, "standard"))
    return result
