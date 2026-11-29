"""Build context-sized report requests without dropping records."""

import json
from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True)
class ReportBatch:
    """A model request and the exact records that fit in it."""

    records: list[dict]
    prompt: str


def estimate_prompt_tokens(text: str) -> int:
    """Estimate mixed-language and JSON input without a network tokenizer."""
    return (len(text.encode("utf-8")) + 1) // 2


def _serialize(records: list[dict]) -> str:
    """Serialize report records as readable JSON lines."""
    return "\n".join(json.dumps(record, ensure_ascii=False, default=str) for record in records)


def _split_record(record: dict, fits: Callable[[list[dict]], bool]) -> list[dict]:
    """Keep all text from an oversize record in individually labeled parts."""
    if fits([record]):
        return [record]

    remaining = _serialize([record])
    parts = []
    identity = {
        key: record[key]
        for key in ("node_id", "generation", "island_id", "type", "timestamp")
        if key in record
    }
    while remaining:
        size = len(remaining)
        part = {**identity, "record_part": len(parts) + 1}
        while size > 0:
            part["record_text"] = remaining[:size]
            if fits([part]):
                break
            size //= 2
        if size == 0:
            raise ValueError("The report prompt leaves no room for an evidence record")
        parts.append(part)
        remaining = remaining[size:]
    return parts


def pack_report_batches(
    records: list[dict], render: Callable[[str], str], max_prompt_tokens: int,
) -> list[ReportBatch]:
    """Fit all evidence into requests, including the instructions in the budget.

    Args:
        records: Evidence records, ordered for the report type.
        render: Function that embeds serialized evidence in the prompt.
        max_prompt_tokens: Input budget after reserving output and overhead.

    Returns:
        Ordered model requests containing every selected record.
    """
    def fits(items: list[dict]) -> bool:
        return estimate_prompt_tokens(render(_serialize(items))) <= max_prompt_tokens

    if not fits([]):
        raise ValueError("The report background and template exceed the model input budget")

    batches = []
    current: list[dict] = []
    for record in records:
        for part in _split_record(record, fits):
            if current and not fits(current + [part]):
                batches.append(ReportBatch(current, render(_serialize(current))))
                current = []
            current.append(part)
    if current:
        batches.append(ReportBatch(current, render(_serialize(current))))
    return batches
