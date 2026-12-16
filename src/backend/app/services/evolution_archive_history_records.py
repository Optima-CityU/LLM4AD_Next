"""Portable, passive projections of saved evolution records.

Never deserialize a candidate through Algorithm.load here. Its companion files,
worktree paths and visualization payloads belong to the original execution.
"""

from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import PurePosixPath
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, ValidationError

from app.schemas.report import ReportType
from app.services.evolution_archive_config import safe_input

HISTORY_EVENTS = {"generated", "migration", "island_diversity_metrics", "final_state", "summary", "error"}
LOG_EVENTS = {"log", "system", "print", "stdout", "stderr", "failed", "status"}
# Reserve launchers, browser content and environment bootstrap files. Ordinary
# source languages do not need registration, even for suffixless files.
_ACTIVE_SOURCE_SUFFIXES = (
    ".html",
    ".htm",
    ".xhtml",
    ".svg",
    ".js",
    ".mjs",
    ".cjs",
    ".hta",
    ".sh",
    ".bash",
    ".zsh",
    ".cmd",
    ".bat",
    ".ps1",
    ".vbs",
    ".exe",
    ".msi",
    ".dll",
    ".com",
    ".scr",
    ".lnk",
    ".url",
    ".desktop",
    ".pth",
)
_BOOTSTRAP_FILES = {"setup.cfg", "pyproject.toml", "package.json"}

_SECRET = re.compile(
    r"(?i)api[-_ ]?key|password|passwd|credential|secret|cookie|authorization|(?:access|private)[-_ ]?key|"
    r"(?:auth|refresh|session|access|bearer)[-_ ]?token|(?:^|[._ -])tokens?(?:[._ -]|$)|"
    r"(?:user|account|project|owner|agent|service|task|provider|gateway|session|execution|run)[-_ ]?ids?$"
)
_ASSIGNMENT = re.compile(
    r"""(?ix)(?:api[-_ ]?key|token|authorization|passwd|password|cookie|credential[s]?|secret(?:[-_]key)?|"""
    r"""(?:private|access)[-_ ]?key|(?:base|api|service|proxy)[-_ ]?url|endpoint|"""
    r"""(?:user|account|task|owner|project|execution|provider|gateway|agent|session|run)[-_ ]?ids?)["']?[ \t]*[:=][ \t]*([^\r\n]*)"""
)
_PRIVATE = re.compile(
    r"(?i)\b(?:bearer|basic)[ \t]+\S+|\b(?:sk-|gh[pousr]_)[\w-]{6,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|"
    r"\b(?:ASIA|AKIA)[A-Z0-9]{16}\b|(?:https?|wss?|s3|redis|postgres(?:ql)?|ssh|ftp|file)://[^\s]+|"
    r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|code_user-[\w-]+|"
    r"(?:/home/|/Users/|/root/|/data/project_home/|[a-z]:\\Users\\)[^\s]+|"
    r"\b[\w.+-]{1,128}@[\w.-]+\.[a-z]{2,}\b"
)
_ACTIVE = re.compile(
    r"(?i)<\s*(?:/\s*)?(?:script|iframe|embed|svg|object|html|style|meta|link|img|audio|video)\b|"
    r"<[a-z][^<>]{0,1024}\son[a-z]+\s*=|"
    r"\b(?:(?:javascript|vbscript)\s*:|data\s*:\s*text/html)"
)
_GENERATION_BINDING = re.compile(r"(?im)^- \*\*LLM (?:Provider|Model):\*\*[^\r\n]*(?:\r?\n)?")
_RESERVED = re.compile(r"(?i)^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)")
_UNSAFE_NAMES = {
    "__pycache__",
    "node_modules",
    "venv",
    "sitecustomize.py",
    "usercustomize.py",
    "setup.py",
    "conftest.py",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "config.yaml",
    "config.yml",
    "config.json",
    "config.py",
    "settings.py",
    "__proto__",
    "constructor",
    "prototype",
}
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_TEXT_BLOCK = 64 * 1024
# These inexpensive, case-sensitive gates skip the full expressions on ordinary
# source and diagnostic lines. Each gate admits a superset of its matches.
_ASSIGNMENT_HINT = re.compile(
    r"""(?:key|token|authorization|passwd|password|cookie|credentials?|secret|url|endpoint|ids?)["']?[ \t]*[:=]"""
)
_PRIVATE_HINT = re.compile(
    r"bearer|basic|sk-|gh[pousr]_|eyj|a[sk]ia|://|-[0-9a-f]{4}-[0-9a-f]{4}-|"
    r"code_user-|/home/|/users/|/root/|/data/project_home/|\\users\\|@"
)


def _filter_line(line: str) -> str | None:
    """Filter one complete line, signalling ambiguous multiline assignments."""
    # Preserve the extra Unicode equivalents recognized by re.IGNORECASE.
    hint = line.lower()
    if not hint.isascii():
        hint = hint.replace("ı", "i").replace("i\u0307", "i").replace("ſ", "s")
    if (":" in hint or "=" in hint) and _ASSIGNMENT_HINT.search(hint):
        for assignment in _ASSIGNMENT.finditer(line):
            if not assignment[1] or assignment[1].startswith((">", "|", '"""', "'''", "\\", "{", "[")):
                return None
        line = _ASSIGNMENT.sub("[redacted]", line)
    if _PRIVATE_HINT.search(hint):
        line = _PRIVATE.sub("[redacted]", line)
    return line


def public_text(value: str) -> str:
    """Filter text without monopolizing the worker during a large log scan."""
    if _CONTROL.search(value) or _ACTIVE.search(value) or "PRIVATE KEY-----" in value:
        return "[redacted]"
    # Assignment values and private tokens never cross a newline. Do not cut
    # through a token at a block boundary or buffer millions of tiny lines.
    output = []
    start = 0
    while start < len(value):
        end = min(start + _TEXT_BLOCK, len(value))
        if end < len(value):
            end = value.find("\n", end)
            end = len(value) if end < 0 else end + 1
        lines = value[start:end].split("\n")
        for index, line in enumerate(lines):
            if not line:
                continue
            filtered = _filter_line(line)
            if filtered is None:
                return "[redacted]"
            lines[index] = filtered
        output.append("\n".join(lines))
        start = end
    return _GENERATION_BINDING.sub("", "".join(output))


def safe_path(name: str) -> bool:
    """Accept exact, portable relative names without hidden or reserved components."""
    parts = name.split("/")
    return (
        0 < len(name) <= 512
        and len(parts) <= 24
        and name.isprintable()
        and len(name.encode()) <= 768
        and name == unicodedata.normalize("NFC", name)
        and not re.search(r'[\\:*?"<>|]', name)
        and public_text(name) == name
        and all(
            part
            and part[0] not in ". "
            and part[-1] not in ". "
            and len(part.encode()) <= 255
            and not _RESERVED.match(part)
            and not _SECRET.search(part)
            and part.casefold() not in _UNSAFE_NAMES
            for part in parts
        )
    )


def _object(pairs: list[tuple[str, Any]]) -> dict:
    """Reject duplicate fields rather than allowing the last value to take effect."""
    result = dict(pairs)
    if len(pairs) != len(result):
        raise ValueError("Duplicate history field")
    return result


def _nonfinite(_value: str) -> None:
    raise ValueError("Non-finite history measurement")


def decode(data: bytes, *, native: bool = False) -> dict:
    """Read one bounded JSON object, translating native infinity sentinels only on export."""
    # A small file of tiny containers can allocate much more than its byte budget.
    if data.count(b"{") + data.count(b"[") + data.count(b",") > 250_000:
        raise ValueError("History record is too complex")
    try:
        value = json.loads(
            data.decode("utf-8-sig" if native else "utf-8"),
            object_pairs_hook=_object,
            parse_constant=(lambda _: None) if native else _nonfinite,
        )
    except RecursionError as exc:
        raise ValueError("Excessive history nesting") from exc
    if not isinstance(value, dict):
        raise ValueError("Expected a history object")
    return value


def encode(record: dict) -> bytes:
    """Serialize only finite, portable JSON."""
    return json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def _identifier(value: str) -> str:
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", value) or not safe_path(value):
        raise ValueError("Invalid evolution identity")
    return value


def _path(value: str) -> str:
    if not isinstance(value, str) or not safe_path(value):
        raise ValueError("Invalid artifact path")
    return value


def source_kind(value: str) -> str:
    """Classify a portable source path without guessing its language."""
    name = PurePosixPath(value).name.casefold()
    if (
        not safe_input(value)
        or name.endswith(_ACTIVE_SOURCE_SUFFIXES)
        or name in _BOOTSTRAP_FILES
        or (name.startswith("requirements") and name.endswith((".txt", ".in")))
    ):
        raise ValueError("Private or active history source")
    return "document" if name.endswith((".md", ".txt")) else "code"


def generated_kind(value: str) -> str:
    """Keep structured snapshots and raw visualization data out of the generic text path."""
    if value.casefold().endswith(".json"):
        if re.search(r"_raw_\d+_\d+\.json$", value, re.I):
            raise ValueError("Reserved generated record")
        return "generated"
    return source_kind(value)


def source_text(text: str) -> str:
    """Keep source intact, except for redaction in standalone comments."""
    clean = public_text(text)
    if clean != text:
        for left, right in zip(text.split("\n"), clean.split("\n"), strict=True):
            if left != right and not (left.lstrip().startswith("//") and right.lstrip().startswith("//")):
                raise ValueError("Unsafe source text")
    return clean


def _artifact_path(value: str) -> str:
    source_kind(_path(value))
    return value


def _timestamp(value: str) -> str:
    try:
        stamp = datetime.fromisoformat(value)
        return (stamp if stamp.tzinfo else stamp.replace(tzinfo=UTC)).astimezone(UTC).isoformat()
    except (ValueError, OverflowError) as exc:
        raise ValueError("Invalid event timestamp") from exc


def _public_metrics(values: dict) -> dict:
    return {
        key: value
        for key, value in values.items()
        if 0 < len(key) <= 128
        and key.isprintable()
        and key.casefold() not in _UNSAFE_NAMES
        and not _SECRET.search(key)
        and public_text(key) == key
    }


_Text = Annotated[str, AfterValidator(public_text)]
_Id = Annotated[str, AfterValidator(_identifier)]
_Path = Annotated[str, AfterValidator(_path)]
_Stamp = Annotated[str, AfterValidator(_timestamp)]
_Count = Annotated[int, Field(ge=0, le=2**53 - 1)]
_Number = Annotated[int, Field(ge=-(2**53 - 1), le=2**53 - 1)] | float
_Metrics = Annotated[dict[str, _Number | None], Field(max_length=4096), AfterValidator(_public_metrics)]


class _Record(BaseModel):
    """Allowlist native fields on export. Import must exactly match that projection."""

    model_config = ConfigDict(strict=True, allow_inf_nan=False, extra="ignore")


class _Metadata(_Record):
    num_instances: _Count | None = None
    successful_instances: _Count | None = None
    failed_instances: _Count | None = None


class _Evaluation(_Record):
    score: _Number | None = None
    metrics: _Metrics | None = None
    monitor_metrics: _Metrics | None = None
    evaluation_time_ms: _Number | None = None
    duration_ms: _Number | None = None
    success: bool | None = None
    status: _Text | None = None
    error: _Text | None = None
    error_message: _Text | None = None
    observation: _Text | None = None
    metadata: _Metadata | None = None
    timing: _Metrics | None = None


class _Custom(_Record):
    evaluation_profile: Literal["standard", "elite"] | None = None
    evaluation_profiles: dict[Literal["standard", "elite"], _Evaluation] | None = None
    evaluation_result: _Evaluation | None = None


class _Provenance(_Record):
    operator: _Text | None = None
    operator_name: _Text | None = None
    change_description: _Text | None = None
    generation_time_ms: _Number | None = None
    tokens_used: _Count | None = None


class _Artifact(_Record):
    file_path: Annotated[str, AfterValidator(_artifact_path)]
    content: Annotated[str, AfterValidator(source_text)]
    language: _Text | None = None
    content_mode: Literal["full", "diff"] | None = None
    is_entrypoint: bool | None = None


class _Candidate(_Record):
    id: _Id
    name: _Text | None = None
    generation: _Count | None = None
    parent_ids: list[_Id] = Field(default_factory=list, max_length=1024)
    island_id: _Count | _Id | None = None
    island: _Count | _Id | None = None
    score: _Number | None = None
    scores: _Metrics | None = None
    metrics: _Metrics | None = None
    description: _Text | None = None
    domain: _Text | None = None
    insight_type: _Text | None = None
    key_innovations: list[_Text] | None = None
    design_notes: _Text | None = None
    lines_added: _Count | None = None
    lines_removed: _Count | None = None
    lines_modified: _Count | None = None
    evaluation: _Evaluation | None = None
    evaluation_failure: _Text | None = None
    generation_meta: _Provenance | None = None
    timing: _Metrics | None = None
    created_at: _Number | None = None
    updated_at: _Number | None = None


class _Generation(_Record):
    generation: _Count
    best_score: _Number | None = None
    worst_score: _Number | None = None
    average_score: _Number | None = None
    total_evaluations: _Count | None = None
    successful_evaluations: _Count | None = None
    failed_evaluations: _Count | None = None
    total_tokens: _Count | None = None
    island_best_scores: _Metrics | None = None
    timing: _Metrics | None = None
    timestamp: _Number | None = None


class _State(_Record):
    state: Literal["idle", "running", "paused", "completed", "failed"] | None = None
    current_generation: _Count | None = None
    total_generations: _Count | None = None
    total_evaluations: _Count | None = None
    total_migrations: _Count | None = None
    global_best_score: _Number | None = None
    start_time: _Number | None = None
    end_time: _Number | None = None
    duration_seconds: _Number | None = None
    metrics_history: list[_Generation] | None = None
    module_timing: Annotated[dict[str, _Metrics], AfterValidator(_public_metrics)] | None = None
    resource_history: list[_Metrics] | None = None


class _Migrant(_Record):
    id: _Id
    source_id: _Id
    source_island_id: _Count | _Id | None = None
    target_island_id: _Count | _Id | None = None
    name: _Text | None = None
    score: _Number | None = None


class _Migration(_Record):
    generation: _Count | None = None
    topology: _Text | None = None
    migrants: list[_Migrant] = Field(min_length=1)


class _Diversity(_Record):
    generation: _Count
    inter_island_code_similarity: _Number | None = None
    duplicate_parent_rate: _Number | None = None
    lineage_coverage: _Number | None = None
    lineage_root_count: _Count | None = None
    profiles: dict[_Id, Annotated[dict[str, _Number | _Text | bool], AfterValidator(_public_metrics)] | None] | None = (
        None
    )


class _Diagnostic(_Record):
    level: Annotated[str, Field(pattern="^[A-Za-z]{1,20}$")] | None = None
    message: _Text | None = None
    stream: Literal["stdout", "stderr"] | None = None
    status: Literal["uninitialized", "pending", "running", "completed", "failed"] | None = None
    error_type: _Text | None = None
    error_message: _Text | None = None


class _ReportParams(_Record):
    language: Literal["zh", "en"] | None = None
    report_type: _Id | None = None
    node_ids: list[_Id] | None = None
    best_node_id: _Id | None = None


class _Report(_Record):
    status: Literal["completed", "failed", "cancelled"]
    content: _Text
    title: _Text | None = None
    created_at: _Stamp
    updated_at: _Stamp
    error: _Text | None = None
    params: _ReportParams = Field(default_factory=_ReportParams)


class _Block(_Record):
    file_path: _Path
    line_start: _Count
    line_end: _Count


class _Advice(_Record):
    block_summary: _Text
    block_ref: _Block | None = None
    feasibility: _Text = ""
    feasibility_reason: _Text = ""
    significance: _Text = ""
    significance_reason: _Text = ""
    concerns: list[_Text] = Field(default_factory=list)
    suggestions: list[_Text] = Field(default_factory=list)
    rationale: _Text = ""
    score: _Number | None = None
    lang: Literal["en", "zh"] = "en"


class _Recommendation(_Block):
    tier: Literal["core", "expanded", "alternative"]
    variant_index: _Count | None = None
    size_lines: _Count = 0
    discovery_rationale: _Text = ""
    advice: _Advice | None = None
    advice_error: _Text | None = None


class _BlockResults(_Record):
    lang: Literal["en", "zh"] = "en"
    goal: _Text = ""
    count: _Count | None = None
    results: list[_Advice] = Field(default_factory=list)
    core: _Recommendation | None = None
    expanded: list[_Recommendation] = Field(default_factory=list)
    alternatives: list[_Recommendation] = Field(default_factory=list)


class _AdvisorReport(_Record):
    status: Literal["completed"]
    data: _BlockResults
    created_at: _Stamp
    updated_at: _Stamp


def report(name: str, value: dict) -> dict:
    """Keep saved text and node selection, never provider bindings or active requests."""
    if name in {"block_advise", "block_recommend"}:
        advisor = _AdvisorReport.model_validate(value)
        if not (advisor.data.results if name == "block_advise" else advisor.data.core):
            raise ValueError("Missing advisor results")
        return advisor.model_dump(exclude_unset=True)
    if name != "summary":
        ReportType(name)
    entry = _Report.model_validate(value)
    if not entry.content.strip() or entry.params.report_type not in (None, name):
        raise ValueError("Invalid saved report")
    return entry.model_dump(exclude_unset=True)


def _attachment(item: Any) -> dict:
    """Validate one file independently of its siblings."""
    return _Artifact.model_validate(item).model_dump(exclude_unset=True)


def _file_list(value: Any, validate: Callable[[Any], Any], on_omission: Callable[[], None] | None) -> list[Any] | None:
    """Skip individual unsafe native files, but reject malformed entries in an uploaded ZIP."""
    if value is None:
        return None
    if not isinstance(value, list):
        if on_omission is None:
            raise ValueError("Invalid candidate file list")
        on_omission()
        return []
    attachments = []
    for item in value:
        try:
            attachments.append(validate(item))
        except ValueError:
            if on_omission is None:
                raise
            on_omission()
    return attachments


def _custom_metadata(value: Any, on_omission: Callable[[], None] | None) -> dict | None:
    """Keep valid optional fields even when a native extension uses a different profile."""
    if value is None:
        return None
    try:
        metadata = _Custom.model_validate(value)
    except ValidationError as exc:
        if on_omission is None:
            raise
        on_omission()
        # A missing profile defaults to standard in AutoDesign. Null means unknown.
        if not isinstance(value, dict):
            return {"evaluation_profile": None}
        invalid = {error["loc"][0]: None for error in exc.errors(include_input=False)}
        metadata = _Custom.model_validate({**value, **invalid})
    return metadata.model_dump(exclude_unset=True)


def candidate(value: dict, *, event: bool = False, on_omission: Callable[[], None] | None = None) -> dict:
    """Project the graph separately from the optional code in generated snapshots."""
    # strip_generated_code_content deliberately nulls bodies in TaskLog. Events
    # never carry code, so a missing or unsupported file cannot erase a node.
    node = _Candidate.model_validate(value)
    if node.id in node.parent_ids:
        raise ValueError("Self-parented candidate")
    data = node.model_dump(exclude_unset=True)
    if "custom_metadata" in value:
        data["custom_metadata"] = _custom_metadata(value["custom_metadata"], on_omission)
    if "changed_files" in value:
        data["changed_files"] = _file_list(value["changed_files"], _path, on_omission)
    if not event and "code_artifacts" in value:
        data["code_artifacts"] = _file_list(value["code_artifacts"], _attachment, on_omission)
    # Algorithm's native file reader requires both fields. No provider binding
    # or original model label is needed to display a historical generation.
    if not event and node.insight_type and node.generation_meta and node.generation_meta.operator:
        data["generation_meta"].update(llm_provider="", llm_model="")
    # The native best exporter writes score=0 even if evaluation is explicitly null.
    if "evaluation" not in data and data.get("score") is not None and not data.get("evaluation_failure"):
        data["evaluation"] = {"score": data["score"], "metrics": data.get("metrics") or {}}
    return data


def state(value: dict) -> dict:
    """Drop embedded configuration, private paths and runtime metadata."""
    data = _State.model_validate(value).model_dump(exclude_unset=True)
    if not any(item is not None and item != [] and item != {} for item in data.values()):
        raise ValueError("Empty state")
    return data


_DOCUMENT = re.compile(
    r"(?:island_(0|[1-9][0-9]{0,7})_)?gen_(0|[1-9][0-9]{0,7})_([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\.md"
)
_SECTIONS = ("Evaluation Results", "Generation Metadata", "Evolution")
_BOUNDARY = re.compile(r"(?m)^## ([^\n]+)$|^ {0,3}(`{3,}|~{3,})([^\n]*)")
_SECTION_ROWS = re.compile(r"\n\n([^\n]*)\n([^\n]*)(?:\n([^\n]*))?")


def document_id(name: str) -> str | None:
    """Recognize only the planner's paired per-node Markdown filename."""
    match = _DOCUMENT.fullmatch(name)
    return match[3] if match else None


def _document_sections(text: str) -> dict[str, tuple[str, ...]] | None:
    """Read the leading rows of ordered native sections outside code fences."""
    sections = {}
    fence = ""
    remaining = _SECTIONS
    for marker in _BOUNDARY.finditer(text):
        title, token, tail = marker.groups()
        if fence:
            if token and token.startswith(fence) and not tail.strip():
                fence = ""
        elif token:
            fence = token
        elif title == "Behavior Data":
            break
        elif title in _SECTIONS:
            rows = _SECTION_ROWS.match(text, marker.end())
            if title not in remaining or text[marker.start() - 2 : marker.start()] != "\n\n" or not rows:
                return None
            remaining = remaining[remaining.index(title) + 1 :]
            sections[title] = rows.groups("")
    return sections


def document_node(name: str, text: str) -> dict | None:
    """Read graph fields from Algorithm._to_markdown when an old export lost the paired JSON.

    The explicit score is rounded by the writer. Metrics, arbitrary prose and
    fenced code are never used to guess a better score or regenerate a file.
    """
    match = _DOCUMENT.fullmatch(name)
    if not match or len(text) > 2 * 1024**2 or public_text(text) != text:
        return None
    island, generation, key = match.groups()
    context = f"island_{island} | gen_{generation}" if island is not None else f"gen_{generation}"
    text = text.replace("\r\n", "\n")
    header = text.split("\n", 11)
    if (
        len(header) != 12
        or not header[0].startswith("# Algorithm: ")
        or len(header[0]) > 1024
        or header[1] != ""
        or header[2] != f"**ID:** `{key}`"
        or header[3] != f"**Context:** {context}"
        or header[4] not in {"**Stage:** evaluation", "**Stage:** insight", "**Stage:** code"}
        or not header[5].startswith("**Domain:** ")
        or not header[6].startswith("**Insight Type:** ")
        or header[7] != f"**Generation:** {generation}"
        or not header[8].startswith("**Created:** ")
        or header[9:11] != ["", "## Description"]
        or not header[11].startswith("\n")
    ):
        return None
    sections = _document_sections(header[11])
    if sections is None or ("Evaluation Results" in sections) != (header[4] == "**Stage:** evaluation"):
        return None
    if "Generation Metadata" in sections and not sections["Generation Metadata"][0].startswith("- **Operator:** "):
        return None
    evaluation = None
    if "Evaluation Results" in sections:
        outcome, detail, following = sections["Evaluation Results"]
        score = re.fullmatch(r"\*\*Score:\*\* (-?[0-9]{1,309}\.[0-9]{4})", outcome)
        if score and detail.startswith("**Evaluation Time:** "):
            if following and not following.startswith("**Error:** "):
                return None
            evaluation = {"score": float(score[1])}
        elif outcome != "**Status:** Failed before a valid score was produced" or not detail.startswith("**Error:** "):
            return None
    parents = []
    if "Evolution" in sections:
        lineage, population, _ = sections["Evolution"]
        if not lineage.startswith("- **Parent IDs:** ") or not population.startswith("- **Population ID:** "):
            return None
        line = lineage.removeprefix("- **Parent IDs:** ")
        if len(line) > 135168 or line.count(", ") >= 1024:
            return None
        parents = [item[1:-1] for item in line.split(", ")]
        if line != ", ".join(f"`{parent}`" for parent in parents):
            return None
    try:
        return candidate(
            {
                "id": key,
                "name": header[0].removeprefix("# Algorithm: "),
                "generation": int(generation),
                "island_id": int(island) if island is not None else None,
                "parent_ids": parents,
                "evaluation": evaluation,
            },
            event=True,
        )
    except ValueError:
        return None


def _event_filename(name: str, data: dict) -> str:
    """Check a single generated reference, including the identity of recovered documents."""
    if not isinstance(name, str) or "/" in name or not safe_path(name):
        raise ValueError("Invalid generated filename")
    generated_kind(name)
    if name.casefold().endswith(".md"):
        island = data.get("island_id") if data.get("island_id") is not None else data.get("island")
        prefix = f"island_{island}_" if island is not None else ""
        if document_id(name) != data["id"] or name != f"{prefix}gen_{data.get('generation')}_{data['id']}.md":
            raise ValueError("Invalid generated filename")
    return name


def event(value: dict, *, on_omission: Callable[[], None] | None = None) -> dict:
    """Use the runner's flat event envelope, preserving only typed public fields."""
    kind = value.get("type")
    if not isinstance(kind, str) or kind not in HISTORY_EVENTS | LOG_EVENTS:
        raise ValueError("Unsupported task event")
    stamp = value.get("timestamp")
    if not isinstance(stamp, str):
        raise ValueError("Invalid event time")
    result = {"type": kind, "timestamp": _timestamp(stamp)}
    if kind == "generated":
        data = candidate(value.get("data"), event=True, on_omission=on_omission)
        fallback = f"gen_{data.get('generation') or 0}_{data['id']}.json"
        try:
            name = _event_filename(value.get("file_name") or fallback, data)
        except ValueError:
            if on_omission is None:
                raise
            # A native event can outlive its file. Use the same neutral name as
            # a file-less node, never an untrusted path from an uploaded ZIP.
            on_omission()
            name = fallback
        result.update(file_name=name, data=data)
    elif kind in {"final_state", "summary"}:
        result["data"] = state(value.get("data"))
    else:
        schema = {"migration": _Migration, "island_diversity_metrics": _Diversity}.get(kind, _Diagnostic)
        payload = schema.model_validate(value).model_dump(exclude_unset=True)
        if schema is _Diagnostic and not any(payload.get(key) for key in ("message", "error_message", "status")):
            raise ValueError("Empty diagnostic")
        result.update(payload)
    return result
