"""Measure every compiled PDF page without treating compilation as acceptance."""

from __future__ import annotations

import importlib
import re
import unicodedata
from collections import Counter
from collections.abc import Callable
from typing import NamedTuple

PDF_CHECK_VERSION = "whole-pdf-geometry-v3"
_MAX_DETAILS = 200
_MATH_DELIMITERS = set("()[]{}|‖⌈⌉⌊⌋⟨⟩")
_QUOTE_PAIRS = {(ord(close), ord(start)): close + start for close, start in ("”“", "’‘")}
_HEADING_NUMBER = re.compile(
    r"^(?:第?[一二三四五六七八九十百〇零]+[章节、.:]|\([一二三四五六七八九十百0-9]+\)|\d+(?:\.\d+)*[.)、:]?)"
)
_REFERENCE_HEADINGS = {"参考文献", "参考资料", "主要参考文献", "references", "bibliography", "workscited"}
_REFERENCE_MARKER = re.compile(r"^\[([0-9]{1,6})\]")
_REFERENCE_REVIEW = {
    "bibliography_working_notes": "Research notes are excluded from the PDF preview. Review the retained references.",
    "bibliography_scope_uncertain": "The bibliography boundary is unclear. Review the working notes retained in the PDF.",
}


class _Line(NamedTuple):
    """Normalized text and the position of the first visible word on a PDF line."""

    text: str
    page: int
    bbox: tuple
    size: float
    width: float
    height: float
    baseline: float


def _delimiter_assemblies(pieces: list[tuple[str, tuple]]) -> list[tuple[str, tuple]]:
    """Identify overlapping pieces of a tall mathematical delimiter only."""
    groups: dict[tuple, list[tuple]] = {}
    for character, bbox in pieces:
        groups.setdefault((character, round(bbox[0], 2), round(bbox[2], 2)), []).append(bbox)
    result = []
    for (character, _left, _right), boxes in groups.items():
        component = []
        bottom = float("-inf")
        for box in sorted(boxes, key=lambda item: item[1]):
            if component and box[1] > bottom + 0.25:
                if len({round(item[1], 2) for item in component}) >= 2:
                    result.append((character, (component[0][0], component[0][1], component[0][2], bottom)))
                component = []
            component.append(box)
            bottom = max(item[3] for item in component)
        if len({round(item[1], 2) for item in component}) >= 2:
            result.append((character, (component[0][0], component[0][1], component[0][2], bottom)))
    return result


def _assembled_delimiter_overlap(first: tuple, second: tuple, math_lines: set, assemblies: list) -> bool:
    """Exclude proven delimiter-piece intersections, not whole math regions."""
    if first[5:7] not in math_lines or second[5:7] not in math_lines:
        return False
    overlap = (max(first[0], second[0]), max(first[1], second[1]), min(first[2], second[2]), min(first[3], second[3]))
    for character, bbox in assemblies:
        if (
            first[4].startswith(character)
            and second[4].startswith(character)
            and abs(first[0] - bbox[0]) <= 0.25
            and abs(second[0] - bbox[0]) <= 0.25
            and overlap[0] >= bbox[0] - 0.25
            and overlap[2] <= bbox[2] + 0.25
            and overlap[1] >= bbox[1] - 0.25
            and overlap[3] <= bbox[3] + 0.25
        ):
            return True
    return False


def _check_missing_glyphs(spans: list[dict], page: int, record: Callable[..., None]) -> None:
    """Report visible .notdef positions without guessing the original character.

    A PDF ToUnicode mapping can assign the same printable character to every
    missing glyph in a font. Its value cannot identify the lost source text.
    """
    seen = set()
    for span in spans:
        if span["type"] == 3 or not span["opacity"]:
            continue
        for codepoint, glyph, _origin, bbox in span["chars"]:
            # Ligature continuations have glyph ID -1, distinct from .notdef.
            if glyph != 0:
                continue
            character = chr(codepoint)
            if character.isspace() or unicodedata.category(character) in {"Cc", "Cf", "Mn", "Me"}:
                continue
            # Filled and stroked text may produce two traces for the same glyph.
            if bbox in seen:
                continue
            seen.add(bbox)
            record(
                "missing_glyph",
                "A PDF font lacks a visible glyph. Check font coverage and render again without rewriting the text.",
                page,
                bbox,
            )


def _kerned_quotes(spans: list[dict]) -> set[tuple]:
    """Locate adjacent full-width quotes drawn together with a reduced advance.

    The end quote has ink on the left and the opening quote on the right.
    MuPDF sometimes splits their overlapping advance boxes into separate
    words. Require the actual adjacent glyphs within one horizontal text run.
    """
    pairs = set()
    for span in spans:
        if span["dir"] != (1, 0):
            continue
        chars = span["chars"]
        size = span["size"]
        for index, first in enumerate(chars[:-1]):
            second = chars[index + 1]
            pair = _QUOTE_PAIRS.get((first[0], second[0]))
            if not pair:
                continue
            x, y = first[2]
            next_x, next_y = second[2]
            if y == next_y and x < next_x < x + size:
                pairs.add((pair, round(x + size, 1), round(next_x, 1), round(y, 1)))
    return pairs


def _normalized(text: str) -> str:
    """Ignore visual line breaking without changing visible identifier glyphs."""
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text.replace("\u200b", "").replace("\u00ad", "")))


def _finding(
    code: str, message: str, *, page: int | None = None, bbox: list | None = None, severity: str = "error"
) -> dict:
    """Build one bounded, source-private measured failure for API consumers."""
    return {"code": code, "severity": severity, "message": message, "page": page, "bbox": bbox}


def _measured_line(line: dict, page: int, width: float, height: float, left: float) -> _Line | None:
    """Keep visible ink for opening and bibliography checks only."""
    spans = [s for s in line["spans"] if s.get("alpha", 255) and s.get("text", "").strip()]
    text = _normalized("".join(span["text"] for span in spans))
    if not text:
        return None
    bbox = line["bbox"]
    if (bbox[3] < height * 0.15 or bbox[1] > height * 0.90) and re.fullmatch(
        r"(?:Page|第)?[-—]?\d+(?:/\d+|页|[-—])?", text
    ):
        return None
    span = spans[0]
    return _Line(text, page, (left, *bbox[1:]), span["size"], width, height, span["origin"][1])


def _title_length(lines: list[_Line], title: str) -> int:
    """Match a complete title across consecutive whole lines at the opening."""
    prefix = ""
    for index, line in enumerate(lines):
        prefix += line.text
        if prefix == title:
            return index + 1
        if not title.startswith(prefix):
            break
    return 0


def _detached_footer(body: _Line, footer: _Line) -> bool:
    """Recognize an isolated, smaller centered footer without matching template text."""
    x0, top, x1, _ = footer.bbox
    return (
        top > footer.height * 0.90
        and top - body.bbox[3] > footer.size
        and footer.size < body.size
        and x1 - x0 < footer.width / 2
        and abs((x0 + x1) / 2 - footer.width / 2) < footer.width * 0.04
    )


def _check_opening(pages: list[list[_Line]], expected: dict, record: Callable[..., None]) -> None:
    """Inspect the opening before repeated page furniture is removed."""
    if not pages or not pages[0]:
        return
    title = _normalized(expected.get("document_title") or "")
    first = pages[0]
    length = _title_length(first, title)
    # A second-page occurrence matters only when the first page is a title alone.
    following = first[length:]
    if length and not following and len(pages) > 1:
        following = pages[1]
    second_length = _title_length(following, title) if length else 0
    if second_length:
        start, repeat = first[0], following[0]
        small, large = sorted((start.size, repeat.size))
        # Small running heads can repeat above a real title. Short names need
        # positive display-size evidence even when the label matches exactly.
        prominent = small >= 13 or (
            small >= max(10, large * 0.75) and len(title) >= 8 and start.bbox[1] >= 0.05 * start.height
        )
        adjacent = repeat.page != start.page or repeat.bbox[1] - first[length - 1].bbox[3] <= 5 * large
        if prominent and adjacent and title not in {"正文", "报告正文", "摘要"}:
            record(
                "duplicate_document_title",
                "The full manuscript title appears twice at the opening. Remove the extra cover or title.",
                repeat.page,
                repeat.bbox,
            )
        following = following[second_length:]

    if following and following[0].text == "报告正文":
        following = following[1:]
    opening = "".join(line.text for line in following[:10])[:160]
    directions = ("参照以下提纲撰写", "申请书正文原则上不超过30页", "请勿删除或改动")
    if not opening.startswith(directions[0]) or not all(marker in opening for marker in directions):
        return
    # A literal manuscript quotation can contain the same stock wording.
    authored = (_normalized(fragment) for fragment in expected.get("paragraph_fragments", []))
    if any(fragment.startswith(directions[0]) and opening.startswith(fragment) for fragment in authored):
        return
    record(
        "template_instructions",
        "The opening contains obsolete application instructions. Remove them from the template.",
        following[0].page,
        following[0].bbox,
    )


def _reference_text(text: str) -> str:
    """Normalize bracket forms and spacing without changing marker numbers."""
    return _normalized(text).casefold().replace("【", "[").replace("】", "]").replace("\u2010", "-")


def _matches_entry(body: str, parts: list[str], index: int, marker_end: int) -> bool:
    """Match one complete entry ending at a line boundary, allowing line wraps."""
    # A short entry can be the prefix of an unrelated numbered sentence.
    # Only a hyphen at a measured line break may be a layout artifact.
    offset = 0
    for position in range(index, len(parts)):
        part = parts[position][marker_end:] if position == index else parts[position]
        if not body.startswith(part, offset):
            if not part.endswith("-") or not body.startswith(part[:-1], offset):
                return False
            part = part[:-1]
            if offset + len(part) == len(body):
                return False
        offset += len(part)
        if offset == len(body):
            return True
    return False


def _reference_columns(page: list[_Line], title: str) -> tuple[list[_Line], list[_Line]] | None:
    """Detect two populated, disjoint columns from the actual ink on a page.

    A running title may span the gutter. On the first page, the title and
    author lines may occupy a full-width band above both columns.
    """
    if not page:
        return None
    middle = page[0].width / 2
    above, left, right = [], [], []
    for line in page:
        if line.bbox[0] >= middle - 1:
            right.append(line)
        elif line.bbox[2] <= middle + 1:
            left.append(line)
        elif line.page == 1 and not left and not right:
            above.append(line)
        elif not (line.text == title and line.bbox[1] < line.height * 0.15):
            return None
    # A short list with one offset label is insufficient evidence of columns.
    if min(len(left), len(right)) < 4:
        return None
    if above and max(line.bbox[3] for line in above) > min(line.bbox[1] for line in left + right):
        return None
    if min(len(left), len(right)) < 8 and sum(bool(_REFERENCE_MARKER.match(line.text)) for line in page) < 3:
        return None
    if min(line.bbox[0] for line in right) - min(line.bbox[0] for line in left) < middle / 2:
        return None
    return above + left, right


def _reference_lines(pages: list[list[_Line]], expected: dict) -> tuple[_Line | None, list[_Line], set[int]]:
    """Limit evidence to bibliography sections, excluding subsequent chapters."""

    def label(text: str) -> str:
        """Strip authored and generated numbering from a whole heading line."""
        return _HEADING_NUMBER.sub("", _normalized(text)).casefold().removesuffix(":")

    boundaries = {label(heading["text"]) for heading in expected.get("headings", [])}
    boundaries.update(label(heading) for heading in expected.get("root_headings", []))
    boundaries.update({"appendix", "acknowledgments", "附录", "致谢"})
    heading = None
    inside = False
    lines = []
    title = _normalized(expected.get("document_title") or "")
    split_pages = set()
    for page in pages:
        if columns := _reference_columns(page, title):
            split_pages.add(page[0].page)
            page = columns[0] + columns[1]
        for line in page:
            if line.text == title and line.bbox[1] < line.height * 0.15:
                continue
            name = label(line.text)
            if name in _REFERENCE_HEADINGS:
                heading = line
                inside = True
            elif name in boundaries:
                inside = False
            elif inside:
                lines.append(line)
    return heading, lines, split_pages


def _check_bibliography(pages: list[list[_Line]], expected: dict, counts: Counter, record: Callable[..., None]) -> None:
    """Verify numbered manuscript entries by both identifier and authored text."""
    entries = expected.get("bibliography_entries") or []
    if not entries:
        return
    counts["bibliography_entries_expected"] = len(entries)
    counts["bibliography_entries_checked"] = 0
    wanted = {}
    for number, entry in enumerate(entries, 1):
        text = _reference_text(entry)
        match = _REFERENCE_MARKER.match(text)
        if not match or int(match[1]) != number or not text[match.end() :]:
            record("bibliography_unverified", "Review the source bibliography numbering.", severity="warning")
            return
        wanted[number] = text[match.end() :]

    heading, lines, split_pages = _reference_lines(pages, expected)
    if not heading:
        record("bibliography_unverified", "The bibliography section could not be located.", severity="warning")
        return
    # Extractors can place a label and its text in separate spans or lines.
    # Use only the leading marker for geometry, never a continuation line.
    parts = [_reference_text(line.text) for line in lines]
    found: dict[int, _Line] = {}
    candidates: dict[int, _Line] = {}
    for index, line in enumerate(lines):
        marker = _REFERENCE_MARKER.match(parts[index])
        if not marker or int(marker[1]) not in wanted:
            continue
        number = int(marker[1])
        candidates.setdefault(number, line)
        if not _matches_entry(wanted[number], parts, index, marker.end()):
            continue
        if number in found:
            record(
                "duplicate_bibliography_entry",
                f"Reference [{number}] appears more than once in the bibliography.",
                line.page,
                line.bbox,
            )
        else:
            found[number] = line
            candidates[number] = line
    counts["bibliography_entries_checked"] = len(found)

    # Column transitions make both a global left edge and vertical order
    # unreliable. Do not infer a missing entry from interleaved column text.
    def column(line: _Line) -> int:
        """Compare left edges only within the same measured column."""
        return int(line.page in split_pages and line.bbox[0] >= line.width / 2 - 1)

    edges: dict[int, list[float]] = {}
    for line in candidates.values():
        edges.setdefault(column(line), []).append(line.bbox[0])
    ambiguous = any(max(xs) - min(xs) > 0.25 * heading.width for xs in edges.values())
    uncertain = ambiguous
    section = "".join(parts)
    unnumbered = {_REFERENCE_MARKER.sub("", part) for part in parts}
    for number, body in wanted.items():
        if number in found:
            continue
        # Text without its marker is ambiguous. As for prose fragments, use
        # substring evidence only for witnesses of eight or more characters.
        text_only = body in unnumbered or (len(body) >= 8 and body in section)
        if ambiguous or number in candidates or text_only or "\ufffd" in section:
            uncertain = True
        else:
            record(
                "missing_bibliography_entry",
                f"Reference [{number}] is missing from the bibliography.",
                heading.page,
                heading.bbox,
            )
    if uncertain:
        record(
            "bibliography_unverified",
            "Review the bibliography manually. Entry text, numbering or column order could not be verified.",
            heading.page,
            heading.bbox,
            severity="warning",
        )
    if ambiguous or len(found) < 2:
        return
    if list(found) != sorted(found):
        record(
            "bibliography_order",
            "The numbered references appear out of their original order.",
            heading.page,
            heading.bbox,
        )
    left = {key: min(xs) for key, xs in edges.items()}
    for number, line in found.items():
        offset = line.bbox[0] - left[column(line)]
        if offset > 2:
            record(
                "bibliography_alignment",
                f"Reference [{number}] starts {offset:.1f} pt farther right than the leftmost number in its column.",
                line.page,
                line.bbox,
                severity="warning",
            )
            break


def _finish(pages: int, checked: int, counts: Counter, checks: list[dict]) -> dict:
    """Keep counts exhaustive even when repeated detail entries are bounded."""
    errors = any(item["severity"] == "error" for item in checks)
    warnings = any(item["severity"] == "warning" for item in checks)
    return {
        "status": "failed" if errors else "needs_review" if warnings else "passed",
        "page_count": pages,
        "checked_pages": checked,
        "counts": dict(counts),
        "checks": checks,
    }


def validate_pdf(pdf: bytes, expectations: dict | None = None) -> dict:
    """Check all pages for collisions, bounds, cell containment and source loss.

    Args:
        pdf: Immutable compiled PDF bytes.
        expectations: Private structural evidence derived from the original AST.

    Returns:
        A serializable quality report. Missing dependencies and incomplete page
        inspection are failures, never successful or silently skipped checks.
    """
    try:
        library = importlib.import_module("pymupdf")
    except ImportError:
        try:
            library = importlib.import_module("fitz")
        except ImportError:
            return _finish(
                0,
                0,
                Counter(validator_unavailable=1),
                [_finding("validator_unavailable", "PyMuPDF is required for complete PDF quality validation")],
            )
    counts: Counter = Counter()
    checks: list[dict] = []
    expected = expectations or {}
    table_headers = [_normalized(table["header"]) for table in expected.get("tables", []) if table["header"]]
    all_text = []
    page_lines = []
    opening_pages: list[list[_Line]] = []
    bibliography_pages: list[list[_Line]] = []
    column_flows: dict[tuple[int, int], list[str]] = {}
    page_count = checked = 0

    def record(
        code: str, message: str, page: int | None = None, bbox: tuple | list | None = None, *, severity: str = "error"
    ) -> None:
        """Count every measured defect and retain a bounded set of locations."""
        counts[code] += 1
        if len(checks) < _MAX_DETAILS:
            checks.append(
                _finding(code, message, page=page, bbox=list(bbox) if bbox is not None else None, severity=severity)
            )

    try:
        with library.open(stream=pdf, filetype="pdf") as document:
            page_count = len(document)
            if not page_count:
                record("empty_pdf", "The compiled PDF has no pages")
            for page_number, page in enumerate(document, 1):
                word_flags = library.TEXTFLAGS_WORDS & ~library.TEXT_MEDIABOX_CLIP
                text_flags = library.TEXTFLAGS_TEXT & ~library.TEXT_MEDIABOX_CLIP
                words = page.get_text("words", flags=word_flags)
                all_text.append(page.get_text("text", sort=False, flags=text_flags))
                width, height = page.rect.width, page.rect.height
                measure = page_number <= 2 or bool(expected.get("bibliography_entries"))
                measured = []
                first_words = {word[5:7]: word[0] for word in words if word[7] == 0} if measure else {}
                lines = []
                math_lines = set()
                baselines = {}
                delimiter_pieces = []
                for block_index, block in enumerate(page.get_text("dict", flags=text_flags).get("blocks", [])):
                    for line_index, line in enumerate(block.get("lines", [])):
                        spans = line.get("spans", [])
                        visible_spans = [span for span in spans if span.get("text", "").strip()]
                        if visible_spans:
                            baselines[(block.get("number", block_index), line_index)] = round(
                                visible_spans[0]["origin"][1], 1
                            )
                        if visible_spans and all("math" in span.get("font", "").lower() for span in visible_spans):
                            math_lines.add((block.get("number", block_index), line_index))
                        for span in visible_spans:
                            if "math" in span.get("font", "").lower() and span["text"] in _MATH_DELIMITERS:
                                delimiter_pieces.append((span["text"], span["bbox"]))
                        literal = "".join(span.get("text", "") for span in spans)
                        bbox = line["bbox"]
                        small_gutter_number = literal.strip().isdigit() and (
                            bbox[1] > page.rect.height * 0.90
                            or (
                                all(span.get("size", 20) <= 8.1 for span in spans)
                                and (bbox[2] < page.rect.width * 0.14 or bbox[0] > page.rect.width * 0.86)
                            )
                        )
                        furniture_area = bbox[3] < page.rect.height * 0.15 or bbox[1] > page.rect.height * 0.90
                        lines.append((literal, furniture_area, small_gutter_number))
                        if measure and visible_spans and not small_gutter_number:
                            left = first_words.get((block.get("number", block_index), line_index), bbox[0])
                            if item := _measured_line(line, page_number, width, height, left):
                                measured.append(item)
                # One-off cover notices cannot be found by comparing repeated
                # page furniture. Keep raw text and collision checks unchanged.
                if (
                    page_number == 1
                    and len(measured) >= 2
                    and measured[-1].text == _normalized(lines[-1][0])
                    and _detached_footer(measured[-2], measured[-1])
                ):
                    lines[-1] = (lines[-1][0], True, True)
                    measured.pop()
                page_lines.append(lines)
                measured.sort(key=lambda line: (round(line.baseline), line.bbox[0]))
                if page_number <= 2:
                    # A page containing a table is not a title-only cover.
                    opening_pages.append(measured)
                assemblies = _delimiter_assemblies(delimiter_pieces)
                counts["words_checked"] += len(words)
                for word in words:
                    if word[0] < -1 or word[1] < -1 or word[2] > width + 1 or word[3] > height + 1:
                        record("outside_page", "Text extends beyond the PDF page", page_number, word[:4])
                active: list = []
                trace = page.get_texttrace()
                _check_missing_glyphs(trace, page_number, record)
                quote_pairs = None
                for word in sorted(words, key=lambda item: item[1]):
                    active = [other for other in active if other[3] - word[1] >= 2]
                    for other in active:
                        intersection_x = min(word[2], other[2]) - max(word[0], other[0])
                        intersection_y = min(word[3], other[3]) - max(word[1], other[1])
                        minimum_height = min(word[3] - word[1], other[3] - other[1])
                        minimum_width = min(word[2] - word[0], other[2] - other[0])
                        if intersection_x >= max(2.0, 0.2 * minimum_width) and intersection_y >= max(
                            2.0, 0.55 * minimum_height
                        ):
                            if _assembled_delimiter_overlap(word, other, math_lines, assemblies):
                                counts["assembled_math_delimiter_pairs"] += 1
                                continue
                            left, right = sorted((word, other), key=lambda item: item[0])
                            pair = left[4][-1:] + right[4][:1]
                            baseline = baselines.get(left[5:7])
                            if pair in _QUOTE_PAIRS.values() and baseline == baselines.get(right[5:7]):
                                if quote_pairs is None:
                                    quote_pairs = _kerned_quotes(trace)
                                if (pair, round(left[2], 1), round(right[0], 1), baseline) in quote_pairs:
                                    counts["kerned_quote_pairs"] += 1
                                    continue
                            record(
                                "text_overlap",
                                "Unrelated PDF words occupy overlapping space",
                                page_number,
                                (
                                    max(word[0], other[0]),
                                    max(word[1], other[1]),
                                    min(word[2], other[2]),
                                    min(word[3], other[3]),
                                ),
                            )
                    active.append(word)
                if expected.get("table_count", 0):
                    tables = page.find_tables(strategy="lines_strict").tables
                    counts["table_fragments_checked"] += len(tables)
                    for table in sorted(tables, key=lambda item: (item.bbox[0], item.bbox[1])):
                        if expected.get("bibliography_entries"):
                            x0, y0, x1, y1 = table.bbox
                            measured = [
                                line
                                for line in measured
                                if not (x0 <= line.bbox[0] <= x1 and y0 <= line.baseline <= y1)
                            ]
                        extracted = table.extract()
                        for row in extracted:
                            literals = [_normalized(value) for value in row if value and _normalized(value)]
                            if literals and any(
                                all(literal in header for literal in literals) for header in table_headers
                            ):
                                continue
                            for column, literal in enumerate(row):
                                if literal:
                                    column_flows.setdefault((len(row), column), []).append(literal)
                        for cell in table.cells:
                            if cell is None:
                                continue
                            for word in words:
                                center_x, center_y = (word[0] + word[2]) / 2, (word[1] + word[3]) / 2
                                if (
                                    cell[0] < center_x < cell[2]
                                    and cell[1] < center_y < cell[3]
                                    and (word[0] < cell[0] - 2 or word[2] > cell[2] + 2)
                                ):
                                    record(
                                        "outside_table_cell",
                                        "Text crosses a measured table cell boundary",
                                        page_number,
                                        word[:4],
                                    )
                if expected.get("bibliography_entries"):
                    bibliography_pages.append(measured)
                checked += 1
                counts["pages_checked"] += 1
    except Exception as exc:
        record("validation_incomplete", f"Complete PDF inspection failed ({type(exc).__name__})")

    text = _normalized("\n".join(all_text))
    furniture = Counter()
    for lines in page_lines:
        furniture.update({_normalized(literal) for literal, area, _ in lines if area and literal.strip()})
    logical_text = "".join(
        literal
        for lines in page_lines
        for literal, area, gutter in lines
        if not gutter and not (area and furniture[_normalized(literal)] >= 2)
    )
    # Table cells can continue on another page while other cells are drawn in
    # between. Their per-column flow is an additional literal retention witness.
    prose_witnesses = [text, logical_text, *("".join(flow) for flow in column_flows.values())]
    prose_witnesses = [_normalized(value).replace("-", "").replace("\u2010", "") for value in prose_witnesses]
    counts["headings_expected"] = len(expected.get("headings", []))
    for heading in expected.get("headings", []):
        if _normalized(heading["text"]) not in text:
            record("missing_heading", "An authored heading is absent from the compiled PDF")
    cursor = 0
    for heading in expected.get("root_headings", []):
        position = text.find(_normalized(heading), cursor)
        if position < 0:
            record("chapter_order", "The compiled PDF does not preserve the confirmed chapter order")
            break
        cursor = position + len(_normalized(heading))
    identifiers = set(expected.get("table_identifiers", []))
    counts["table_identifiers_expected"] = len(identifiers)
    for identifier in sorted(identifiers):
        if _normalized(identifier) not in text:
            record("missing_table_identifier", "An original table identifier is absent from the compiled PDF")
    if "canonical_blocks_expected" in expected:
        required = [(identity, edge) for identity in expected["canonical_blocks_expected"] for edge in ("start", "end")]
        observed = [(item.get("id"), item.get("edge")) for item in expected.get("canonical_blocks_observed", [])]
        occurrences = Counter(observed)
        counts["canonical_blocks_expected"] = len(expected["canonical_blocks_expected"])
        counts["canonical_markers_observed"] = len(observed)
        for identity in required:
            if occurrences[identity] == 0:
                record("canonical_block_missing", "A canonical manuscript block was hidden or omitted by the layout")
            elif occurrences[identity] > 1:
                record("canonical_block_duplicated", "A canonical manuscript block was emitted more than once")
        observed_blocks = []
        for identity, _edge in observed:
            if not observed_blocks or observed_blocks[-1] != identity:
                observed_blocks.append(identity)
        # Typst can query an inline image's trailing marker before its leading
        # marker at the same layout position. Both edges must still occur once;
        # only the order of complete canonical blocks is authoritative.
        if observed_blocks != expected["canonical_blocks_expected"] and not any(
            occurrences[item] != 1 for item in required
        ):
            record("canonical_block_order", "The layout changed canonical manuscript block order or provenance")
    fragments = expected.get("paragraph_fragments", [])
    counts["paragraph_fragments_expected"] = len(fragments)
    for fragment in fragments:
        literal = _normalized(fragment).replace("-", "").replace("\u2010", "")
        if not any(literal in witness for witness in prose_witnesses):
            record("missing_prose_fragment", "An original prose or table-cell text fragment is absent from the PDF")
        else:
            counts["paragraph_fragments_checked"] += 1
    table_cursor = 0
    for table in expected.get("tables", []):
        header = _normalized(table["header"])
        position = text.find(header, table_cursor) if header else table_cursor
        if position < 0:
            record("missing_table_header", "An original table header is absent from the compiled PDF")
            continue
        row_cursor = position + len(header)
        for anchor in table["row_anchors"]:
            normalized = _normalized(anchor)
            if not normalized:
                continue
            row_position = text.find(normalized, row_cursor)
            if row_position < 0:
                record("table_row_order", "Table row text is missing or no longer follows the authored row order")
                break
            counts["table_rows_checked"] += 1
            row_cursor = row_position + len(normalized)
        table_cursor = row_cursor
    counts["ast_formula_nodes_preserved"] = expected.get("formula_count", 0)
    counts["ast_citation_nodes_preserved"] = expected.get("citation_count", 0)
    if checked != page_count:
        record("unchecked_pages", "Not every PDF page was inspected")
    if checked == page_count and checked:
        _check_opening(opening_pages, expected, record)
        _check_bibliography(bibliography_pages, expected, counts, record)
    review = expected.get("bibliography_review")
    if review in _REFERENCE_REVIEW:
        record(review, _REFERENCE_REVIEW[review], severity="warning")
    if expected.get("bibliography_notes_blocks", 0) > 0:
        counts["bibliography_notes_blocks"] = expected["bibliography_notes_blocks"]
    if not checks:
        checks.append(
            {
                "code": "whole_document_checked",
                "severity": "info",
                "message": "Every PDF page passed the configured structural and geometry checks",
                "page": None,
                "bbox": None,
            }
        )
    if expected.get("formula_count") or expected.get("citation_count"):
        checks.append(
            {
                "code": "math_citation_check_scope",
                "severity": "info",
                "message": "Formula and citation counts describe retained AST nodes, not verified PDF mathematical semantics",
                "page": None,
                "bbox": None,
            }
        )
    return _finish(page_count, checked, counts, checks)
