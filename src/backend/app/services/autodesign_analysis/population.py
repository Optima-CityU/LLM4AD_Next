"""Aggregate measured fitness and raw metrics for the dashboard and offline plots."""

from __future__ import annotations

from bisect import bisect_left
from collections import defaultdict
from pathlib import Path
from statistics import mean, pstdev

from app.services import autodesign_results as results

MAX_MEMBERS = 4096
_MAX_GROUPS = 128
_GROUP_BUDGET = 1024


def _lerp(left: float, right: float, fraction: float) -> float:
    """Interpolate without overflowing the span of opposite finite extremes."""
    if left < 0 < right:
        return left * (1 - fraction) + right * fraction
    return left + (right - left) * fraction


def _quantile(values: list, fraction: float) -> float:
    """Use inclusive linear quantiles, matching NumPy's default method."""
    position = (len(values) - 1) * fraction
    index = int(position)
    if position == index:
        return values[index]
    return _lerp(values[index], values[index + 1], position - index)


def _histogram(values: list) -> list[dict]:
    """Return Sturges bins, closing the upper edge of the last bin only."""
    if not values:
        return []
    low, high = values[0], values[-1]
    if low == high:
        return [{"low": low, "high": high, "count": len(values)}]
    size = min(16, 1 + (len(values) - 1).bit_length())
    bins = []
    start, left = 0, low
    for i in range(1, size):
        right = _lerp(low, high, i / size)
        # Adjacent floating point values may have no representable intermediate edges.
        if left < right < high:
            end = bisect_left(values, right, lo=start)
            bins.append({"low": left, "high": right, "count": end - start})
            start, left = end, right
    bins.append({"low": left, "high": high, "count": len(values) - start})
    return bins


def _measure(rows: list[dict], metric: str | None, *, histogram: bool = False) -> dict:
    """Separate failed, missing and valid measurements before computing any statistic."""
    values = []
    failed = 0
    for row in rows:
        if row["error"]:
            failed += 1
            continue
        value = row["score"] if metric is None else row["metrics"].get(metric)
        if value is not None:
            values.append(value)
    values.sort()
    summary = {
        "total": len(rows),
        "count": len(values),
        "failed": failed,
        "missing": len(rows) - failed - len(values),
        "min": values[0] if values else None,
        "max": values[-1] if values else None,
        "mean": mean(values) if values else None,
        "std": pstdev(values) if values else None,
        "median": _quantile(values, 0.5) if values else None,
        "q1": _quantile(values, 0.25) if values else None,
        "q3": _quantile(values, 0.75) if values else None,
    }
    if histogram:
        summary["bins"] = _histogram(values)
    return summary


def _distribution(rows: list[dict], generation: int | None, partial: bool) -> dict:
    """Bound group detail independently from the complete per-metric calculations."""
    metrics: list[str | None] = [None]
    seen = set()
    groups: dict[str, dict[int, list[dict]]] = {"generations": defaultdict(list), "islands": defaultdict(list)}
    for row in rows:
        for key in row["metrics"]:
            if key not in seen:
                if len(seen) == results._MAX_METRICS:
                    partial = True
                    break
                seen.add(key)
                metrics.append(key)
        if row["generation"] is not None:
            groups["generations"][row["generation"]].append(row)
        if "island_id" in row:
            groups["islands"][row["island_id"]].append(row)

    limit = min(_MAX_GROUPS, _GROUP_BUDGET // len(metrics))
    for name, buckets in groups.items():
        if buckets and (len(buckets) > limit or sum(map(len, buckets.values())) != len(rows)):
            partial = True
        ids = sorted(buckets)
        visible = ids[-limit:] if name == "generations" else ids[:limit]
        groups[name] = {key: buckets[key] for key in visible}

    distributions = []
    for metric in metrics:
        summary = _measure(rows, metric, histogram=True)
        for name, buckets in groups.items():
            summary[name] = [{"id": key, **_measure(group, metric)} for key, group in buckets.items()]
        distributions.append({"metric": metric, **summary})
    return {
        "source": "checkpoint" if generation is not None else "candidates",
        "generation": generation,
        "partial": partial,
        "metrics": distributions,
    }


def checkpoint(root: Path, record: dict, *, partial: bool) -> dict | None:
    """Compute the checkpoint population independently from previous evaluations.

    Args:
        root: Authorized task workspace.
        record: Latest verified checkpoint with a population array.
        partial: Whether checkpoint discovery encountered unreadable sources.

    Returns:
        Aggregate data or None when no usable population exists.
    """
    population = record["population"]
    members = results._Run(root, candidate_limit=MAX_MEMBERS)
    partial |= len(population) > MAX_MEMBERS
    for item in population[:MAX_MEMBERS]:
        members._candidate(results._mapping(item))

    # IGA stores both a global snapshot and island copies. Assign each ID once
    # using current membership, never treating the second copy as a new score.
    islands = results._mapping(record.get("metadata")).get("islands", [])
    if not isinstance(islands, list):
        islands = []
        partial = True
    partial |= len(islands) > _MAX_GROUPS
    assigned = set()
    remaining = MAX_MEMBERS
    for island in islands[:_MAX_GROUPS]:
        index = results._mapping(island).get("island_id")
        entries = results._mapping(island).get("population")
        if type(index) is not int or not 0 <= index < 2**53 or not isinstance(entries, list):
            partial = True
            continue
        partial |= len(entries) > remaining
        for item in entries[:remaining]:
            remaining -= 1
            key = results._mapping(item).get("id")
            if not results._label(key) or key in assigned:
                partial = True
                continue
            if key not in members.candidates:
                partial = True
                if not members._candidate(item):
                    continue
            members.candidates[key]["island_id"] = index
            assigned.add(key)
    if not members.candidates:
        return None
    return _distribution(list(members.candidates.values()), record["generation"], partial or members.partial)


def attach(data: dict, distribution: dict | None) -> None:
    """Attach population aggregates and retain only a bounded inspectable candidate sample.

    Args:
        data: Normalized run with the full set of available candidate IDs.
        distribution: Latest readable checkpoint population, if one exists.
    """
    rows = data["candidates"]
    if distribution or rows:
        data["population"] = distribution or _distribution(rows, None, data["partial"])
    limit = results._MAX_CANDIDATES
    if len(rows) <= limit:
        return
    # Preserve the exported winner and Pareto front, then spread any remaining
    # slots across the run instead of dropping everything after generation N.
    priority = sorted(
        (row for row in rows if row["id"] == data["best_id"] or row["pareto"]),
        key=lambda row: row["id"] != data["best_id"],
    )
    keep = {row["id"] for row in priority[:limit]}
    available = [row for row in rows if row["id"] not in keep]
    slots = limit - len(keep)
    for index in range(slots):
        keep.add(available[index * (len(available) - 1) // max(1, slots - 1)]["id"])
    data["candidates"] = [row for row in rows if row["id"] in keep]
    data["partial"] = True
