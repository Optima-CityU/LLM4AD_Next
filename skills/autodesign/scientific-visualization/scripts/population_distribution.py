"""Plot the recorded AutoDesign distribution. Pass --pdf on trusted local replay for vector output."""

import csv
import sys

import matplotlib.pyplot as plt
from llm4ad_analysis import Experiment
from matplotlib.ticker import MaxNLocator

STATS = ("total", "count", "failed", "missing", "min", "q1", "median", "q3", "max", "mean", "std")
INK, BLUE, ACCENT = "#172A3A", "#166E88", "#A23E19"
STYLE = {
    "font.family": "DejaVu Sans",
    "font.size": 9,
    "text.usetex": False,
    "text.parse_math": False,
    "text.color": INK,
    "axes.labelcolor": INK,
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.edgecolor": "#657480",
    "axes.axisbelow": True,
    "axes.titleweight": "bold",
    "axes.titlesize": 9.5,
    "axes.titlepad": 9,
    "grid.color": "#DDE4EA",
    "legend.edgecolor": "white",
    "legend.framealpha": 1.0,
    "pdf.fonttype": 42,
    "savefig.facecolor": "white",
}


def _tables(data, field, series):
    """Export the exact statistics and bin intervals used to construct the figure."""
    source = (field, data["source"], data["generation"], data["partial"])
    with open("population.csv", "w", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(("field", "source", "checkpoint_generation", "partial", "group", "id", *STATS))
        for kind, rows in (("all", [series]), ("island", series["islands"]), ("generation", series["generations"])):
            for row in rows:
                writer.writerow((*source, kind, row.get("id"), *(row.get(key) for key in STATS)))
    with open("histogram.csv", "w", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(("field", "low_inclusive", "high", "high_inclusive", "count"))
        for i, item in enumerate(series["bins"], 1):
            writer.writerow((field, item["low"], item["high"], i == len(series["bins"]), item["count"]))


def _histogram(ax, series, paired, unit):
    """Draw exact bin widths, preserving a point mass as a single observed value."""
    bins = series["bins"]
    left = [item["low"] for item in bins]
    widths = [item["high"] - item["low"] for item in bins]
    heights = [item["count"] for item in bins]
    median = series["median"]
    value_label = f"Observed value ({unit})" if unit and unit.isascii() else "Observed value"
    if paired:
        tick_axis = ax.xaxis
        ax.set(xlabel="Count", ylabel=value_label, xlim=(0, max(heights) * 1.12))
        ax.grid(axis="x")
        ax.barh(left, heights, height=widths, align="edge", color=BLUE, edgecolor="white", linewidth=0.6)
        if not any(widths):
            ax.hlines(median, 0, heights[0], color=BLUE, linewidth=6)
        ax.axhline(median, color="white", linewidth=2.7)
        ax.axhline(median, color=ACCENT, ls="--", linewidth=1.5, label=f"Median {median:.4g}")
    else:
        tick_axis = ax.yaxis
        ax.set(xlabel=value_label, ylabel="Count", ylim=(0, max(heights) * 1.2))
        ax.grid(axis="y")
        ax.bar(left, heights, width=widths, align="edge", color=BLUE, edgecolor="white", linewidth=0.6)
        if not any(widths):
            ax.vlines(median, 0, heights[0], color=BLUE, linewidth=6)
            ax.set_xticks([median])
        ax.axvline(median, color="white", linewidth=2.7)
        ax.axvline(median, color=ACCENT, ls="--", linewidth=1.5)
    tick_axis.set_major_locator(MaxNLocator(nbins=5, integer=True))
    if paired:
        ax.legend(loc="upper center", fontsize=8)
    ax.set_title("a    Distribution" if paired else f"Distribution    ·    Median {median:.4g}", loc="left")


def _spread(ax, groups, label):
    """Show each group's measured extrema, quartiles and median without interpolation."""
    x = [row["id"] for row in groups]
    ax.set_title("b    Spread by " + label.lower(), loc="left")
    ax.grid(axis="y")
    ax.set_xlabel(label)
    ax.vlines(x, [g["min"] for g in groups], [g["max"] for g in groups], color=INK, lw=0.9, label="Range")
    ax.vlines(x, [g["q1"] for g in groups], [g["q3"] for g in groups], color=BLUE, lw=4, label="Q1–Q3")
    ax.scatter(
        x, [g["median"] for g in groups], color=ACCENT, edgecolors="white", lw=0.7, s=24, zorder=3, label="Median"
    )
    if len(x) <= 7:
        ax.set_xticks(x)
    else:
        ax.xaxis.set_major_locator(MaxNLocator(nbins=6, integer=True))
    ax.margins(x=0.08)
    ax.legend(
        loc="upper center", fontsize=8, ncol=3, columnspacing=1, handlelength=1, handletextpad=0.4
    )


def plot(metric=None):
    """Render the selected population summary, PNG and underlying tables.

    Args:
        metric: Raw metric key. None selects internal fitness.
    """
    experiment = Experiment.current()
    data = experiment.population()
    unit = experiment.summary().get("units", {}).get(metric)
    series = next((item for item in data.get("metrics", []) if item["metric"] == metric), None)
    if not series or not series["count"] or not series["bins"]:
        raise ValueError("No finite population measurements for this field. Check the metric and available results.")
    field = "score" if metric is None else f"metrics.{metric}"
    _tables(data, field, series)
    title = "Internal fitness" if metric is None else "Raw metric · " + metric
    if metric is not None and (not metric.isascii() or len(metric) > 24):
        title = "Raw metric (see population.csv)"
    scope = "Checkpoint population" if data["source"] == "checkpoint" else "Recorded candidates"
    if data["source"] == "checkpoint" and data["generation"] is not None:
        scope += f" · generation {data['generation']}"
    counts = f"Valid {series['count']} / {series['total']}     Failed {series['failed']}     Missing {series['missing']}"
    if data["partial"]:
        counts += "     Partial coverage"
    print(field, scope, counts)
    print("Median", series["median"], "Q1", series["q1"], "Q3", series["q3"])
    groups = [row for row in series["islands"] if row["count"]]
    label = "Island"
    if len(groups) < 2:
        groups = [row for row in series["generations"] if row["count"]]
        label = "Generation"
    paired = len(groups) > 1
    with plt.rc_context(STYLE):
        fig, axes = plt.subplots(
            1, 2 if paired else 1, figsize=(7.1, 3.65), layout="constrained",
            squeeze=False, sharey=paired, width_ratios=[1, 1.2] if paired else [1],
        )
        header = f"{title}    /    {scope}"
        fig.suptitle(header, fontsize=10 if len(header) < 73 else 8, weight="bold")
        fig.supxlabel(counts, fontsize=8)
        _histogram(axes[0, 0], series, paired, unit)
        if paired:
            _spread(axes[0, 1], groups, label)
            # Reserve space above the measured extrema for the shared legends.
            lower, upper = axes[0, 0].get_ylim()
            axes[0, 0].set_ylim(lower, upper + 0.14 * (upper - lower))
        fig.savefig("population.png", dpi=300)
        if "--pdf" in sys.argv[1:]:
            fig.savefig("population.pdf", metadata={"CreationDate": None})
        plt.close(fig)
