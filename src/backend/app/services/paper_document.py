"""Deterministic Pandoc AST preparation and declarative layout compilation."""

from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import shutil
import subprocess
import unicodedata
from typing import Any

DOCUMENT_PIPELINE_VERSION = "pandoc-document-ast-v1"
MAX_LAYOUT_ADAPTER_BYTES = 32 * 1024
MARKDOWN_READER = "markdown-raw_html-raw_tex-raw_attribute"
_NUMBERED = re.compile(
    r"^\s*(?:[一二三四五六七八九十百]+[、．.]|[（(][一二三四五六七八九十百\d]+[）)]|\d+(?:\.\d+)*(?:[.、．)]|\s))"
)
_LONG_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_:/?.#%+@~=&\-]{11,}")
_DEFAULT_PLAN = {
    "schema_version": 1,
    "rationale": "Deterministic content-preserving document layout.",
    "body_font_size": 11.0,
    "table_font_size": 8.5,
    "leading_em": 0.65,
    "heading_numbering": "preserve",
    "table_width_strategy": "content",
    "break_tables": True,
    "wrap_identifiers": True,
    "preserve_template_geometry": True,
}
_TYPE_SCALE_LIMITS = {
    "heading_1_pt": (10, 22),
    "heading_2_pt": (9, 20),
    "reference_pt": (8, 14),
    "reference_leading_em": (0.4, 1.2),
    "table_leading_em": (0.4, 1.2),
}


def validate_layout_adapter(
    adapter: str | None,
    allowed_imports: set[str] | None = None,
    *,
    allow_historical_wrapper: bool = False,
) -> str | None:
    """Accept bounded presentation declarations, not manuscript or file readers.

    Args:
        adapter: Model-authored Typst declarations, or None for the baseline.
        allowed_imports: Exact template resource paths available in the compiler.
        allow_historical_wrapper: Preserve bytes when reconstructing a stored build identity.

    Returns:
        The unchanged adapter text. Comments and strings are never executed here.

    Raises:
        ValueError: If size, syntax, imports, or presentation boundaries fail.
    """
    if adapter is None:
        return None
    if not isinstance(adapter, str) or "\x00" in adapter:
        raise ValueError("Layout adapter must be UTF-8 presentation text")
    try:
        size = len(adapter.encode("utf-8"))
    except UnicodeError as exc:
        raise ValueError("Layout adapter must be valid UTF-8 text") from exc
    if size > MAX_LAYOUT_ADAPTER_BYTES:
        raise ValueError("Layout adapter exceeds the 32 KiB UTF-8 limit")
    code = list(adapter)
    strings = {}
    index = 0
    while index < len(adapter):
        start = index
        if adapter.startswith("//", index):
            end = adapter.find("\n", index)
            index = len(adapter) if end < 0 else end
        elif adapter.startswith("/*", index):
            depth = 1
            index += 2
            while index < len(adapter) and depth:
                if adapter.startswith("/*", index):
                    depth += 1
                    index += 2
                elif adapter.startswith("*/", index):
                    depth -= 1
                    index += 2
                else:
                    index += 1
            if depth:
                raise ValueError("Layout adapter has an unterminated comment")
        elif adapter[index] == '"':
            index += 1
            while index < len(adapter):
                if adapter[index] == "\\":
                    index += 2
                elif adapter[index] == '"':
                    index += 1
                    break
                else:
                    index += 1
            if index > len(adapter) or adapter[index - 1] != '"':
                raise ValueError("Layout adapter has an unterminated string")
            strings[start] = (index, adapter[start:index])
        else:
            index += 1
            continue
        for position in range(start, min(index, len(code))):
            if code[position] != "\n":
                code[position] = " "
        if start in strings:
            code[start] = "~"
    clean = "".join(code)
    # The catalog owns render-document. Reject direct, namespaced and nested
    # invocations without blocking imports or ordinary local show rules.
    if not allow_historical_wrapper and (
        re.search(r"(?<![\w-])render-document\s*(?:\.\s*with\s*)?\(", clean)
        or re.search(r"#show\s*:\s*(?:[\w-]+\s*\.\s*)*render-document\b", clean)
    ):
        raise ValueError(
            "The platform already applies the document wrapper. Remove the second "
            "#show: template invocation and keep only local presentation rules."
        )
    forbidden = {
        "read",
        "eval",
        "include",
        "sys",
        "std",
        "plugin",
        "csv",
        "json",
        "yaml",
        "xml",
        "toml",
        "cbor",
        "metadata",
        "query",
        "lorem",
        "pdf",
        "panic",
    }
    if forbidden.intersection(re.findall(r"[A-Za-z_][A-Za-z0-9_-]*", clean)):
        raise ValueError(
            "Layout adapter cannot read files, execute dynamic code, forge provenance, or generate document content"
        )
    for match in re.finditer(r"\b(?:image|raw)\b", clean):
        if not re.search(r"\b(?:show|set)\s+$", clean[: match.start()]):
            raise ValueError("Layout adapters may style images/code but cannot load or generate their content")
    position = 0
    while position < len(clean):
        while position < len(clean) and (clean[position].isspace() or clean[position] == ";"):
            position += 1
        if position == len(clean):
            break
        command = re.match(r"#(set|show|let|import)\b", clean[position:])
        if command is None:
            raise ValueError("Layout adapters may contain only set/show/let/import declarations, not body text")
        start = position
        position += command.end()
        stack = []
        while position < len(clean):
            character = clean[position]
            if character in "([{":
                stack.append(character)
            elif character in ")]}":
                if not stack or {")": "(", "]": "[", "}": "{"}[character] != stack.pop():
                    raise ValueError("Layout adapter has unmatched presentation delimiters")
            elif character == "\n" and not stack:
                preceding = clean[start:position].rstrip()
                if not preceding.endswith(("=>", "=", ":", ",")):
                    break
            position += 1
        if stack:
            raise ValueError("Layout adapter has unmatched presentation delimiters")
        if command[1] == "import":
            literal = next(((offset, value) for offset, value in strings.items() if start <= offset < position), None)
            if literal is None:
                raise ValueError("Layout adapter imports must use literal selected-template paths")
            try:
                path = json.loads(literal[1][1])
            except ValueError as exc:
                raise ValueError("Layout adapter import path must be a literal UTF-8 string") from exc
            if (
                not isinstance(path, str)
                or not path.startswith("/styles/")
                or not path.endswith(".typ")
                or ".." in path.split("/")
            ):
                raise ValueError("Layout adapter imports must stay within selected template resources")
            if allowed_imports is not None and path.lstrip("/") not in allowed_imports:
                raise ValueError("Layout adapter import is not a selected template resource")
        elif command[1] == "set":
            expression = clean[start + command.end() : position].strip().rstrip(";").rstrip()
            opening = expression.find("(")
            if (
                opening < 1
                or not expression.endswith(")")
                or not re.fullmatch(r"[A-Za-z_][\w.-]*", expression[:opening].strip())
            ):
                raise ValueError("Layout set declarations must contain only a presentation function call")
            depth = 0
            for offset, character in enumerate(expression[opening:], opening):
                if character == "(":
                    depth += 1
                elif character == ")":
                    depth -= 1
                    if depth == 0 and offset != len(expression) - 1:
                        raise ValueError("Layout set declarations cannot append document content")
        position += 1
    return adapter


def complete_layout_adapter(plan: dict | None = None, adapter: str | None = None) -> str:
    """Compose deterministic safeguards and actual model presentation code."""
    # This is also the historical hash preimage. Both the render request and
    # the isolated compiler validate new input before composing it.
    text = validate_layout_adapter(adapter, allow_historical_wrapper=True)
    return layout_adapter(plan) + ("\n// Model-authored presentation adapter.\n" + text + "\n" if text else "")


def _is_identifier(token: str) -> bool:
    """Distinguish technical IDs from ordinary words such as Contribution."""
    return any(character.isdigit() or character in "_:/?.#%+@~=&-" for character in token)


def normalize_layout_plan(plan: dict | None) -> dict:
    """Validate bounded declarative data in both the parent and isolated worker.

    Args:
        plan: An already approved plan, or None for the deterministic default.

    Returns:
        A canonical JSON-compatible dictionary with no executable layout fields.

    Raises:
        ValueError: If the plan contains unknown, missing, or unsafe values.
    """
    if plan is None:
        return dict(_DEFAULT_PLAN)
    if not isinstance(plan, dict) or set(plan) - {"type_scale"} != set(_DEFAULT_PLAN):
        raise ValueError("Layout plan must contain exactly the supported declarative fields")
    result = dict(plan)
    if "type_scale" in plan:
        scale = plan["type_scale"]
        if not isinstance(scale, dict) or scale.keys() != _TYPE_SCALE_LIMITS.keys():
            raise ValueError("Layout type scale requires all supported size and spacing fields")
        for name, (low, high) in _TYPE_SCALE_LIMITS.items():
            if type(scale[name]) not in {int, float} or not low <= scale[name] <= high:
                raise ValueError(f"Layout {name} must be a finite number between {low} and {high}")
        result["type_scale"] = {key: float(value) for key, value in scale.items()}
    if type(result["schema_version"]) is not int or result["schema_version"] != 1:
        raise ValueError("Unsupported layout plan schema_version")
    if not isinstance(result["rationale"], str) or not 1 <= len(result["rationale"]) <= 2000:
        raise ValueError("Layout rationale must be a string of 1 to 2000 characters")
    for name, low, high in [("body_font_size", 8, 14), ("table_font_size", 7, 11), ("leading_em", 0.4, 1.2)]:
        value = result[name]
        if type(value) not in {int, float} or not math.isfinite(value) or not low <= value <= high:
            raise ValueError(f"Layout {name} must be a finite number between {low} and {high}")
        result[name] = float(value)
    if not isinstance(result["heading_numbering"], str) or result["heading_numbering"] not in {"preserve", "automatic"}:
        raise ValueError("Unsupported heading numbering policy")
    if not isinstance(result["table_width_strategy"], str) or result["table_width_strategy"] not in {
        "content",
        "authored",
    }:
        raise ValueError("Unsupported table width strategy")
    for name in ["break_tables", "wrap_identifiers", "preserve_template_geometry"]:
        if result[name] is not True:
            raise ValueError(f"Layout {name} must be true")
    return result


def layout_plan_hash(plan: dict | None) -> str:
    """Hash complete canonical plan data, including the bounded rationale."""
    return hashlib.sha256(
        json.dumps(normalize_layout_plan(plan), sort_keys=True, ensure_ascii=False, allow_nan=False).encode()
    ).hexdigest()


def layout_adapter(plan: dict | None) -> str:
    """Compile a declarative plan into presentation-only trusted Typst rules.

    Args:
        plan: A validated plan. No raw Typst or source paths are accepted.

    Returns:
        Rules placed after the complete template wrapper and before the body.
    """
    value = normalize_layout_plan(plan)
    body = value["body_font_size"]
    table = value["table_font_size"]
    leading = value["leading_em"]
    heading_gap = max(10.0, body)
    # Keep the exact historical hash input for templates without a type scale.
    heading_size = f"{body:g}pt * (if it.level == 1 {{ 1.25 }} else if it.level == 2 {{ 1.1 }} else {{ 1 }})"
    table_leading = leading
    heading_above = "1.1em"
    if scale := value.get("type_scale"):
        heading_above = f"{scale['heading_1_pt']:g}pt"
        heading_gap = max(10.0, body - 2)
        heading_size = (
            f"if it.level == 1 {{ {scale['heading_1_pt']:g}pt }} "
            f"else if it.level == 2 {{ {scale['heading_2_pt']:g}pt }} else {{ {body:g}pt }}"
        )
        table_leading = scale["table_leading_em"]
    numbering = '"1.1"' if value["heading_numbering"] == "automatic" else "none"
    return f"""// {DOCUMENT_PIPELINE_VERSION}; generated from a validated declarative plan.
#set text(size: {body:g}pt)
#set par(leading: {leading:g}em)
#set heading(numbering: {numbering})
#show heading: it => block(above: {heading_above}, below: {heading_gap:g}pt, sticky: true, breakable: false)[
  #set par(first-line-indent: 0pt)
  #set text(size: {heading_size}, weight: "bold")
  #if it.numbering != none {{ context counter(heading).display(it.numbering); h(0.5em) }}
  #it.body
]
#show figure.where(kind: table): set block(breakable: true)
#show table: set text(size: {table:g}pt)
#show table.cell: set par(first-line-indent: 0pt, leading: {table_leading:g}em, spacing: 0.4em)
"""


def _nodes(value: Any):
    """Yield typed Pandoc nodes without interpreting arbitrary author strings."""
    if isinstance(value, dict):
        if isinstance(value.get("t"), str):
            yield value
        for child in value.values():
            yield from _nodes(child)
    elif isinstance(value, list):
        for child in value:
            yield from _nodes(child)


def _plain(value: Any) -> str:
    """Read visible plain content for bounded structure and preservation checks."""
    if isinstance(value, list):
        return "".join(_plain(child) for child in value)
    if not isinstance(value, dict):
        return ""
    kind, content = value.get("t"), value.get("c")
    if kind == "Str":
        return content
    if kind == "Quoted":
        # Pandoc stores the quote type separately from the enclosed inlines.
        quote, inlines = content
        opening, closing = "“”" if quote["t"] == "DoubleQuote" else "‘’"
        return opening + _plain(inlines) + closing
    if kind in {"Space", "SoftBreak", "LineBreak"}:
        return " "
    if kind in {"Code", "Math"}:
        return content[-1]
    if kind in {"RawInline", "RawBlock"}:
        return ""
    if kind == "Link" or kind == "Image":
        return _plain(content[1])
    if kind == "Span":
        return _plain(content[1])
    if kind == "Cite":
        return _plain(content[1])
    return _plain(content)


def _table_rows(content: list) -> list:
    """Read Pandoc's table-head/body/foot structure without flattening cells."""
    if len(content) != 6:
        raise ValueError("Unsupported Pandoc Table AST shape")
    rows = list(content[3][1])
    for body in content[4]:
        rows.extend(body[2])
        rows.extend(body[3])
    rows.extend(content[5][1])
    return rows


def _text_runs(value: Any):
    """Yield literal display text separated at math/citation/unknown boundaries."""
    if isinstance(value, list):
        for child in value:
            yield from _text_runs(child)
        return
    if not isinstance(value, dict):
        yield None
        return
    kind, content = value.get("t"), value.get("c")
    if kind == "Str":
        yield content
    elif kind in {"Space", "SoftBreak", "LineBreak"}:
        yield " "
    elif kind in {"Para", "Plain", "Strong", "Emph", "Underline", "Strikeout", "SmallCaps"}:
        yield from _text_runs(content)
    elif kind in {"Span", "Link"}:
        yield from _text_runs(content[1])
    else:
        yield None


def _text_fragments(value: Any) -> list[str]:
    """Choose bounded literal prose witnesses without math display assumptions."""
    result, run = [], []
    for token in [*_text_runs(value), None]:
        if token is not None:
            run.append(token)
            continue
        text = re.sub(r"\s+", "", unicodedata.normalize("NFKC", "".join(run)))
        run = []
        if len(text) < 8:
            continue
        if len(text) <= 48:
            result.append(text)
        else:
            middle = (len(text) - 28) // 2
            result.extend([text[:28], text[middle : middle + 28], text[-28:]])
    return result


def _literal_cell(cell: list) -> str:
    """Keep row-order witnesses independent of mathematical/citation display."""
    if any(node["t"] in {"Math", "Cite", "RawInline", "RawBlock"} for node in _nodes(cell[-1])):
        return ""
    return _plain(cell[-1]).strip()


_REFERENCE_HEADINGS = {"参考文献", "参考资料", "主要参考文献", "references", "bibliography", "works cited"}
_WORKING_HEADINGS = {
    "研究边界与事实来源",
    "文献证据表",
    "研究空白与候选研究路线",
    "候选研究路线",
    "待作者确认的问题",
    "工作笔记",
    "研究笔记",
    "working notes",
    "evidence table",
    "candidate research directions",
    "questions for the author",
}
_REFERENCE_NUMBER = re.compile(r"\[([0-9]{1,6})\]")


def _heading_name(block: dict) -> str:
    """Match complete section labels after removing an authored outline prefix."""
    label = unicodedata.normalize("NFKC", _plain(block["c"][2])).strip()
    return _NUMBERED.sub("", label, count=1).removesuffix(":").strip().casefold()


def _numbered_references(blocks: list[dict]) -> list[dict]:
    """Recognize a complete sequence, retaining Pandoc links and inline formatting."""
    paragraphs = []
    for block in blocks:
        if block["t"] not in {"Para", "Plain"}:
            return []
        inlines = block["c"]
        # Pandoc can put an entire list in a single paragraph. A continuation
        # line belongs to the previous entry unless it starts another label.
        start = 0
        for index, item in enumerate(inlines[:-1]):
            if item["t"] in {"SoftBreak", "LineBreak"} and _REFERENCE_NUMBER.match(_plain(inlines[index + 1])):
                paragraphs.append({**block, "c": inlines[start:index]})
                start = index + 1
        paragraphs.append({**block, "c": inlines[start:]})
    for index, paragraph in enumerate(paragraphs, 1):
        text = _plain(paragraph["c"]).strip()
        marker = _REFERENCE_NUMBER.match(text)
        if not marker or int(marker[1]) != index or not text[marker.end() :].strip():
            return []
        if _REFERENCE_NUMBER.search(text, marker.end()):
            return []
    return paragraphs


def _bibliography_projection(blocks: list[dict]) -> tuple[list[dict], dict]:
    """Separate the legacy evidence worksheet from its formal bibliography.

    Args:
        blocks: Top-level Pandoc blocks in saved chapter order.

    Returns:
        A display sequence and private expectations. Only an unambiguous
        worksheet can be projected. Unknown sections stay in the proof.
    """
    headings = [(i, b["c"][0], _heading_name(b)) for i, b in enumerate(blocks) if b["t"] == "Header"]
    sections = []
    uncertain = False
    for pos, (start, level, title) in enumerate(headings):
        if title not in _REFERENCE_HEADINGS or (sections and start < sections[-1][1]):
            continue
        end = next((i for i, depth, _ in headings[pos + 1 :] if depth <= level), len(blocks))
        children = [(i, name) for i, depth, name in headings[pos + 1 :] if i < end and depth == level + 1]
        nested = [(i, name) for i, name in children if name in _REFERENCE_HEADINGS]
        mixed = any(name in _WORKING_HEADINGS for _, name in children)
        if mixed or nested:
            # A single formal list must close the dedicated worksheet. Preserve
            # independent essays, appendices, and additional reference lists.
            if (
                level != 1
                or not mixed
                or len(nested) != 1
                or nested[0] != children[-1]
                or any(name not in _WORKING_HEADINGS for _, name in children[:-1])
                or any(
                    b["t"] != "BlockQuote" or not _plain(b.get("c")).startswith(("本文件记录", "本章记录"))
                    for b in blocks[start + 1 : children[0][0]]
                )
            ):
                uncertain = True
                continue
            list_start = nested[0][0] + 1
        else:
            list_start = start + 1
            # A plain introduction before a numbered list is author content.
            # Keep it in place and apply the entry style to the list alone.
            while list_start < end and blocks[list_start]["t"] in {"Para", "Plain"}:
                if _REFERENCE_NUMBER.match(_plain(blocks[list_start]["c"]).strip()):
                    break
                list_start += 1
        items = _numbered_references(blocks[list_start:end])
        if not items:
            if mixed or any(_REFERENCE_NUMBER.match(_plain(b.get("c")).strip()) for b in blocks[list_start:end]):
                uncertain = True
            continue
        sections.append((start + 1 if mixed else list_start, end, list_start, items))
    checks: dict[str, Any] = {
        "bibliography_entries": [],
        "bibliography_indices": [],
        "bibliography_notes_blocks": 0,
    }
    if uncertain or len(sections) > 1:
        checks["bibliography_review"] = "bibliography_scope_uncertain"
        return blocks, checks
    if not sections:
        return blocks, checks
    first, end, list_start, items = sections[0]
    if list_start > first:
        checks["bibliography_review"] = "bibliography_working_notes"
        checks["bibliography_notes_blocks"] = list_start - first
    checks["bibliography_entries"] = [_plain(item["c"]).strip() for item in items]
    checks["bibliography_indices"] = list(range(first, first + len(items)))
    return blocks[:first] + items + blocks[end:], checks


def document_structure(document: dict, entry_paths: list[str]) -> dict:
    """Describe document structure without sending paragraph bodies to a model."""
    headings, tables = [], []
    formulas = citations = 0
    for node in _nodes(document.get("blocks", [])):
        kind, content = node["t"], node.get("c")
        if kind == "Header":
            text = _plain(content[2])
            headings.append({"level": content[0], "text": text, "authored_numbering": bool(_NUMBERED.match(text))})
        elif kind == "Table":
            text = _plain([cell[-1] for row in _table_rows(content) for cell in row[1]])
            tokens = [token for token in _LONG_TOKEN.findall(text) if _is_identifier(token)]
            tables.append(
                {
                    "index": len(tables),
                    "rows": len(_table_rows(content)),
                    "columns": len(content[2]),
                    "column_widths": [
                        spec[1].get("c") if spec[1].get("t") == "ColWidth" else None for spec in content[2]
                    ],
                    "long_token_count": len(tokens),
                    "max_token_length": max(map(len, tokens), default=0),
                }
            )
        elif kind == "Math":
            formulas += 1
        elif kind == "Cite":
            citations += len(content[0])
    return {
        "schema_version": 1,
        "entry_paths": list(entry_paths),
        "headings": headings,
        "tables": tables,
        "formula_count": formulas,
        "citation_count": citations,
        "authored_numbering": any(item["authored_numbering"] for item in headings),
    }


def document_layout_context(entries: list[tuple[str, bytes]], entry_paths: list[str]) -> dict:
    """Parse the exact ordered Markdown inputs and return model-safe structure.

    Args:
        entries: Immutable author resources.
        entry_paths: Confirmed unique ordered Markdown input paths.

    Returns:
        Heading/table summaries and formula/citation counts, without paragraphs.
    """
    resources = dict(entries)
    if not entry_paths or len(set(entry_paths)) != len(entry_paths):
        raise ValueError("Document context requires unique ordered Markdown inputs")
    if any(path not in resources or not path.lower().endswith((".md", ".markdown")) for path in entry_paths):
        raise ValueError("Document context requires existing Markdown inputs")
    converter = shutil.which("pandoc")
    if not converter:
        raise ValueError("Pandoc is unavailable for document structure parsing")
    process = subprocess.run(
        [converter, "--sandbox", f"--from={MARKDOWN_READER}", "--to=json"],
        input=b"\n\n".join(resources[path] for path in entry_paths),
        capture_output=True,
        timeout=20,
        check=False,
    )
    if process.returncode:
        raise ValueError("Markdown document structure could not be parsed")
    return document_structure(json.loads(process.stdout), entry_paths)


def _wrap_token(token: str) -> str:
    """Add only discretionary visual breaks, preserving every identifier glyph."""
    chunks = []
    run = ""
    for character in token:
        run += character
        if character in ":/.?#=&_-" or len(run) >= 4:
            chunks.append(run)
            run = ""
    if run:
        chunks.append(run)
    return "\u200b".join(chunks)


def prepare_document(document: dict, plan: dict | None = None) -> tuple[dict, dict]:
    """Apply structured presentation transforms without rewriting body content.

    Args:
        document: Original Pandoc JSON AST, retained unchanged.
        plan: Strict declarative presentation plan.

    Returns:
        A transformed copy and private quality expectations for the compiler.

    Raises:
        ValueError: If automatic numbering conflicts with authored labels.
    """
    value = normalize_layout_plan(plan)
    blocks, bibliography = _bibliography_projection(document.get("blocks", []))
    document = {**document, "blocks": blocks}
    structure = document_structure(document, [])
    if value["heading_numbering"] == "automatic" and structure["authored_numbering"]:
        raise ValueError("Automatic heading numbering conflicts with authored heading numbers; choose preserve")
    result = copy.deepcopy(document)
    identifiers = []
    tables = []
    fragments = []
    for node in _nodes(document.get("blocks", [])):
        if node["t"] in {"Para", "Plain"}:
            fragments.extend(_text_fragments(node))
        elif node["t"] == "Table":
            rows = _table_rows(node["c"])
            head_count = len(node["c"][3][1])
            header_cells = [cell for row in rows[:head_count] for cell in row[1]]
            header = (
                "".join(_literal_cell(cell) for cell in header_cells)
                if all(_literal_cell(cell) for cell in header_cells)
                else ""
            )
            tables.append(
                {
                    "header": header,
                    "row_anchors": [
                        next((_literal_cell(cell)[:28] for cell in row[1] if _literal_cell(cell)), "")
                        for row in rows[head_count:]
                    ],
                }
            )
    for node in _nodes(result.get("blocks", [])):
        if node["t"] != "Table":
            continue
        content = node["c"]
        if value["table_width_strategy"] == "content":
            for spec in content[2]:
                spec[1] = {"t": "ColWidthDefault"}
        for row in _table_rows(content):
            for cell in row[1]:
                for inline in _nodes(cell[-1]):
                    if inline["t"] == "Str":
                        text = inline["c"]
                        identifiers.extend(token for token in _LONG_TOKEN.findall(text) if _is_identifier(token))
                        inline["c"] = _LONG_TOKEN.sub(
                            lambda match: _wrap_token(match[0]) if _is_identifier(match[0]) else match[0], text
                        )
    expectations = {
        **bibliography,
        "headings": structure["headings"],
        "root_headings": [item["text"] for item in structure["headings"] if item["level"] == 1],
        "table_identifiers": identifiers,
        "paragraph_fragments": list(dict.fromkeys(fragments)),
        "tables": tables,
        "table_count": len(structure["tables"]),
        "formula_count": structure["formula_count"],
        "citation_count": structure["citation_count"],
    }
    return result, expectations


def _compact_table(rows: list) -> bool:
    """Keep short text rows whole while allowing oversized cells to span pages."""
    for row in rows:
        cells = row[1]
        for cell in cells:
            # Use a conservative full-width text budget scaled to column count.
            # Leave complex media and multi-paragraph cells to native pagination.
            body = cell[-1]
            if len(body) > 1 or len(_plain(body)) * len(cells) > 720:
                return False
            if any(n["t"] in {"Image", "Math", "LineBreak", "Table", "CodeBlock"} for n in _nodes(body)):
                return False
    return True


def mark_canonical_blocks(
    document: dict, *, bibliography_indices: list[int] | None = None, layout_plan: dict | None = None
) -> tuple[dict, list[str]]:
    """Attach nonprinting compiler provenance to canonical content blocks.

    Args:
        document: The deterministically prepared AST, never adapter-authored body.
        bibliography_indices: Paragraph positions in the derived proof with numbered entries.
        layout_plan: Optional bounded typography for numbered reference paragraphs.

    Returns:
        A marked copy and the expected ordered block identities. Markers travel
        inside ordinary paragraphs/headings and table body cells so duplication
        or hiding by a show rule is observable in the compiler query.
    """
    result = copy.deepcopy(document)
    identities = []
    marked = []
    references = set(bibliography_indices or [])
    scale = normalize_layout_plan(layout_plan).get("type_scale")
    for index, block in enumerate(result.get("blocks", [])):
        digest = hashlib.sha256(json.dumps(block, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:20]
        identity = f"{index:05d}-{digest}"
        identities.append(identity)
        candidates = []
        search = block
        if block["t"] == "Table":
            rows = _table_rows(block["c"])
            search = [cell[-1] for row in rows[len(block["c"][3][1]) :] for cell in row[1]]
        for node in _nodes(search):
            if node["t"] in {"Para", "Plain"}:
                candidates.append(node["c"])
            elif node["t"] == "Header":
                candidates.append(node["c"][2])

        def marker(edge: str, *, inline: bool, block_identity: str = identity) -> dict:
            """Build one trusted marker without scientific text or model input."""
            payload = f'#metadata((llm4ad_block: "{block_identity}", edge: "{edge}"))'
            return {"t": "RawInline" if inline else "RawBlock", "c": ["typst", payload]}

        if candidates:
            candidates[0].insert(0, marker("start", inline=True))
            candidates[-1].append(marker("end", inline=True))
            opening = ""
            if index in references:
                # Keep labels and authored inlines intact, overriding the Chinese
                # first-line indent only inside this bibliography entry.
                gap = "0.45em"
                if scale:
                    # Leave a little more space between entries than within one.
                    leading = scale["reference_pt"] * scale["reference_leading_em"]
                    gap = f"{leading + 3:g}pt"
                opening = (
                    f"#block(width: 100%, above: {gap}, below: {gap})[\n"
                    "#set par(first-line-indent: 0pt, hanging-indent: 2.2em, justify: false)\n"
                )
                if scale:
                    opening += (
                        f"#set text(size: {scale['reference_pt']:g}pt)\n"
                        f"#set par(leading: {scale['reference_leading_em']:g}em)\n"
                    )
            elif block["t"] == "Table" and _compact_table(rows):
                # Keep compact rows together. For short reading tables, use
                # the real column widths and fonts to decide whether the
                # whole table can move together without wasting a page.
                opening = "#[\n#set table.cell(breakable: false)\n"
                if scale and len(rows) <= 12:
                    opening += (
                        "#show figure.where(kind: table): it => layout(area => {\n"
                        "  if measure(it, width: area.width).height <= 7cm {\n"
                        "    block(breakable: false, it)\n"
                        "  } else { it }\n"
                        "})\n"
                    )
            if opening:
                marked.extend(
                    [{"t": "RawBlock", "c": ["typst", opening]}, block, {"t": "RawBlock", "c": ["typst", "]"]}]
                )
            else:
                marked.append(block)
        else:
            marked.extend([marker("start", inline=False), block, marker("end", inline=False)])
    result["blocks"] = marked
    return result, identities
