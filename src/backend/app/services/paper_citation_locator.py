"""Locate unique source passages without altering their text or guessing a position."""

from __future__ import annotations

import math
import re
from array import array
from bisect import bisect_left, bisect_right
from collections.abc import Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import pymupdf

_MAX_PDF_BYTES = 100 * 1024 * 1024
_MAX_PAGES = 500
_MAX_PAGE_CHARS = 100_000
_MAX_CHARS = 2_000_000
_MAX_RECTS = 512
_CONTEXT = 120
_SPACES = re.compile(r"\s+")


@dataclass(frozen=True)
class _Page:
    """Keep packed, unrotated character boxes and the displayed crop transform."""

    start: int
    end: int
    transform: pymupdf.Matrix
    boxes: array


def _character_boxes(text_page: pymupdf.TextPage, text: str) -> array:
    """Align PDF glyphs one-to-one with plain text, retaining newline slots."""
    boxes = array("f")
    position = 0
    for block in text_page.extractRAWDICT()["blocks"]:
        for line in block.get("lines", []):
            for span in line["spans"]:
                for char in span["chars"]:
                    if char["c"] != text[position]:
                        raise ValueError("PDF glyph and plain text indexes differ")
                    boxes.extend(char["bbox"])
                    position += 1
            if text[position] != "\n":
                raise ValueError("Missing PDF line boundary")
            boxes.extend((0, 0, 0, 0))
            position += 1
    if position != len(text):
        raise ValueError("Incomplete PDF character map")
    return boxes


def _read_pdf(content: bytes) -> tuple[str, list[_Page]]:
    """Extract the entire bounded PDF once, without rasterizing or storing images."""
    if len(content) > _MAX_PDF_BYTES or b"%PDF-" not in content[:1024]:
        return "", []
    import pymupdf

    parts: list[str] = []
    pages: list[_Page] = []
    offset = 0
    with pymupdf.open(stream=content, filetype="pdf") as document:
        if (
            not document.is_pdf
            or document.needs_pass
            or document.is_repaired
            or not 0 < len(document) <= _MAX_PAGES
        ):
            return "", []
        for page in document:
            text_page = page.get_textpage(flags=pymupdf.TEXTFLAGS_TEXT)
            text = text_page.extractText()
            end = offset + len(text)
            # A truncated index could falsely identify a repeated quote as unique.
            if len(text) > _MAX_PAGE_CHARS or end > _MAX_CHARS:
                return "", []
            view = page.rect
            if view.is_empty or view.is_infinite:
                return "", []
            # Glyphs and page.rect include /UserUnit, but rotation_matrix's
            # translation uses the unscaled crop. Translate in the unit square.
            transform = pymupdf.Matrix(page.rotation) * pymupdf.Matrix(
                1 / view.width, 1 / view.height
            )
            transform.e = float(page.rotation in (90, 180))
            transform.f = float(page.rotation in (180, 270))
            pages.append(_Page(offset, end, transform, _character_boxes(text_page, text)))
            parts.append(text)
            offset = end
    return "".join(parts), pages


def _rectangles(text: str, pages: list[_Page], start: int, end: int) -> list[dict]:
    """Highlight just the selected characters on each line in PDF.js coordinates."""
    import pymupdf

    rects = []
    for number, page in enumerate(pages, 1):
        if page.end <= start or page.start >= end:
            continue
        left = max(start, page.start)
        for line in text[left : min(end, page.end)].split("\n"):
            first = left + len(line) - len(line.lstrip())
            last = left + len(line.rstrip())
            left += len(line) + 1
            if first >= last:
                continue
            if len(rects) >= _MAX_RECTS:
                return []
            selected = page.boxes[4 * (first - page.start) : 4 * (last - page.start)]
            box = pymupdf.Rect(
                min(selected[0::4]), min(selected[1::4]), max(selected[2::4]), max(selected[3::4])
            )
            box = box * page.transform
            if not all(math.isfinite(value) for value in box):
                return []
            x, y = max(0, box.x0), max(0, box.y0)
            width, height = min(1, box.x1) - x, min(1, box.y1) - y
            if width <= 0 or height <= 0:
                return []
            rects.append({"page": number, "x": x, "y": y, "width": width, "height": height})
    return rects


def _unresolved(quote: str, status: str = "missing") -> dict:
    """Keep the request without attaching unverified context or coordinates."""
    return {
        "status": status,
        "quote": quote,
        "before": "",
        "after": "",
        "start": None,
        "end": None,
        "page": None,
        "rects": [],
    }


def _candidates(
    text: str, needle: str, prefix: str, suffix: str, low: int, high: int
) -> Iterator[int]:
    """Yield all starts in [low, high), allowing the quote to span later pages."""
    # Context may abut the quote or omit the separating whitespace. Search
    # the combined literal to avoid rescanning long runs of repeated words.
    prefixes = (prefix,) if not prefix or prefix.endswith(" ") else (prefix, prefix + " ")
    suffixes = (suffix,) if not suffix or suffix.startswith(" ") else (suffix, " " + suffix)
    for prior in prefixes:
        for following in suffixes:
            pattern = prior + needle + following
            limit = high - 1 + len(needle) + len(following)
            pos = text.find(pattern, max(0, low - len(prior)), limit)
            while pos >= 0:
                yield pos + len(prior)
                # Overlapping occurrences count too (e.g. "aa" in "aaa").
                pos = text.find(pattern, pos + 1, limit)


class CitationLocator:
    """Reusable index for one immutable source within a single publication."""

    def __init__(self, content: str | bytes) -> None:
        """Index raw text or PDF bytes without retaining a live PDF document."""
        self._pages: list[_Page] = []
        if isinstance(content, bytes):
            try:
                content, self._pages = _read_pdf(content)
            except Exception:
                # Corrupt, encrypted or unreadable evidence must not block drafting.
                content = ""
        self._text = content if len(content) <= _MAX_CHARS else ""
        self._folded = _SPACES.sub(" ", self._text)
        # A folded boundary after a run of N spaces skips N-1 extra source characters.
        self._boundaries = array("I")
        self._extra = array("I", [0])
        for gap in re.finditer(r"\s{2,}", self._text):
            self._boundaries.append(gap.start() + 1 - self._extra[-1])
            self._extra.append(self._extra[-1] + gap.end() - gap.start() - 1)
        self._astral = array(
            "I", (m.start() for m in re.finditer(r"[\U00010000-\U0010ffff]", self._text))
        )

    def _original(self, index: int) -> int:
        """Translate a folded boundary back to a source code-point boundary."""
        return index + self._extra[bisect_right(self._boundaries, index)]

    def _utf16(self, index: int) -> int:
        """Add one UTF-16 code unit per preceding supplementary character."""
        return index + bisect_left(self._astral, index)

    def locate(
        self, *, quote: str, before: str = "", after: str = "", page: int | None = None
    ) -> dict:
        """Find one passage, preserving case, punctuation and original line endings.

        Args:
            quote: Source excerpt. Only whitespace runs are interchangeable.
            before: Optional adjacent prefix of the excerpt.
            after: Optional adjacent suffix of the excerpt.
            page: Optional one-based starting page for a PDF.

        Returns:
            The original excerpt, context, exclusive absolute UTF-16 offsets and
            normalized PDF rectangles, or a missing or ambiguous result. PDF
            offsets refer to the concatenated PyMuPDF plain text of all pages.
        """
        if not self._text or max(len(quote), len(before), len(after)) > _MAX_CHARS:
            return _unresolved(quote)
        needle = _SPACES.sub(" ", quote).strip()
        if not needle:
            return _unresolved(quote)
        low, high = 0, len(self._folded)
        if self._pages and page is not None:
            if not 1 <= page <= len(self._pages):
                return _unresolved(quote)
            target = self._pages[page - 1]
            indexes = range(high + 1)
            low = bisect_left(indexes, target.start, key=self._original)
            high = bisect_left(indexes, target.end, key=self._original)

        prefix = _SPACES.sub(" ", before).lstrip()
        suffix = _SPACES.sub(" ", after).rstrip()
        # Constrain the first non-space glyph by page. Explicit outer spaces
        # still belong to the requested excerpt, even across a page boundary.
        leading, trailing = quote[0].isspace(), quote[-1].isspace()
        if leading:
            prefix = prefix.rstrip() + " "
        if trailing:
            suffix = " " + suffix.lstrip()
        matches = _candidates(self._folded, needle, prefix, suffix, low, high)
        found = next(matches, None)
        if found is None:
            return _unresolved(quote)
        if next(matches, None) is not None:
            return _unresolved(quote, "ambiguous")
        start, end = self._original(found - leading), self._original(found + len(needle) + trailing)
        rects = _rectangles(self._text, self._pages, start, end) if self._pages else []
        if self._pages and not rects:
            return _unresolved(quote)
        return {
            "status": "located",
            "quote": self._text[start:end],
            "before": self._text[max(0, start - _CONTEXT) : start],
            "after": self._text[end : end + _CONTEXT],
            "start": self._utf16(start),
            "end": self._utf16(end),
            "page": rects[0]["page"] if rects else None,
            "rects": rects,
        }


def locate_citation(
    content: str | bytes, *, quote: str, before: str = "", after: str = "", page: int | None = None
) -> dict:
    """Locate a single citation. Reuse CitationLocator for multiple excerpts.

    Args:
        content: Original text or PDF bytes.
        quote: Verbatim excerpt to locate.
        before: Optional immediately preceding text.
        after: Optional immediately following text.
        page: Optional one-based first PDF page.

    Returns:
        The match result described by CitationLocator.locate.
    """
    return CitationLocator(content).locate(quote=quote, before=before, after=after, page=page)
