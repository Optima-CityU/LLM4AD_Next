"""Validate and optionally refresh the stock compatibility sample offline."""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import runpy
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path


def measure_boundaries(pdf: bytes, markers: list[tuple[str, str]]) -> list[dict]:
    """Measure actual heading and following text boxes in a compiled PDF.

    Args:
        pdf: Actual bytes emitted by the application's existing isolated worker.
        markers: Unique heading prefixes and the corresponding following text.

    Returns:
        Per-boundary glyph gaps, page identities, and wrapped heading line counts.
    """
    with tempfile.TemporaryDirectory(prefix="llm4ad-nsfc-geometry-") as temporary:
        path = Path(temporary) / "geometry.pdf"
        path.write_bytes(pdf)
        xml = subprocess.check_output(["pdftotext", "-bbox-layout", str(path), "-"], text=True)
    document = ET.fromstring(xml)
    rows = []
    for page_number, page in enumerate(document.findall(".//{*}page"), 1):
        for line in page.findall(".//{*}line"):
            rows.append((page_number, line, "".join(line.itertext()).replace(" ", "").replace("\n", "")))
    result = []
    for heading, following in markers:
        start = next(index for index, row in enumerate(rows) if heading in row[2])
        end = next(index for index, row in enumerate(rows) if following in row[2])
        heading_rows = rows[start:end]
        result.append(
            {
                "heading": heading,
                "heading_page": rows[start][0],
                "body_page": rows[end][0],
                "heading_lines": len(heading_rows),
                "gap_pt": round(
                    float(rows[end][1].attrib["yMin"]) - max(float(row[1].attrib["yMax"]) for row in heading_rows), 6
                ),
            }
        )
    return result


def main() -> None:
    """Use the existing worker and pinned fonts, writing only this NSFC bundle."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write-samples", action="store_true")
    args = parser.parse_args()
    assets = Path(__file__).resolve().parent
    repository = assets.parents[5]
    helper = runpy.run_path(str(assets.parent / "simple-paper" / "validate_sample.py"))
    worker, fonts = helper["application_worker"](repository)
    style = (assets / "nsfc-proposal.typ").read_bytes()
    resources = {"nsfc-proposal.typ": style, "sample.typ": (assets / "sample.typ").read_bytes()}
    native, pdf = helper["run_worker"](worker, resources, fonts)
    if native["status"] != "ready" or native["diagnostics"] or pdf is None:
        raise AssertionError(native)
    sample = helper["inspect_pdf"](pdf, ["NSFC 兼容排版样例", "模板样例", "立项依据", "研究内容", "研究基础"])
    geometry, geometry_pdf = helper["run_worker"](
        worker,
        {"nsfc-proposal.typ": style, "geometry.typ": (assets / "geometry.typ").read_bytes()},
        fonts,
        entry="geometry.typ",
    )
    if geometry["status"] != "ready" or geometry["diagnostics"] or geometry_pdf is None:
        raise AssertionError(geometry)
    boundaries = measure_boundaries(
        geometry_pdf,
        [
            ("段落标题甲", "段落正文甲"),
            ("列表标题乙", "列表正文乙"),
            ("表格标题丙", "表格正文丙"),
            ("长标题丁", "长标题正文丁"),
            ("页末标题戊", "页末正文戊"),
        ],
    )
    assert all(item["gap_pt"] >= 5 and item["heading_page"] == item["body_page"] for item in boundaries), boundaries
    assert boundaries[3]["heading_lines"] >= 2 and boundaries[4]["heading_page"] >= 3, boundaries
    with tempfile.TemporaryDirectory(prefix="llm4ad-nsfc-metadata-") as temporary:
        path = Path(temporary) / "sample.pdf"
        path.write_bytes(pdf)
        info = subprocess.check_output(["pdfinfo", str(path)], text=True)
    report = {
        "status": "passed",
        "typst_python_version": importlib.metadata.version("typst"),
        "pdf_creator": next(line.split(":", 1)[1].strip() for line in info.splitlines() if line.startswith("Creator:")),
        "worker_sha256": hashlib.sha256(worker.encode()).hexdigest(),
        "style_sha256": hashlib.sha256(style).hexdigest(),
        "actual_application_worker": True,
        "ignore_system_fonts": True,
        "network_isolated": True,
        "sample": sample,
        "geometry": boundaries,
        "warnings": [],
    }
    if args.write_samples:
        (assets / "sample.pdf").write_bytes(pdf)
        subprocess.run(
            [
                "pdftoppm",
                "-f",
                "1",
                "-singlefile",
                "-scale-to",
                "640",
                "-png",
                str(assets / "sample.pdf"),
                str(assets / "sample"),
            ],
            check=True,
            timeout=20,
        )
        (assets / "validation.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        metadata = json.loads((assets / "metadata.json").read_text())
        metadata["sample"]["pages"] = sample["pages"]
        metadata["verification"] = {
            "report": "validation.json",
            "actual_application_worker": True,
            "network_isolated": True,
            "warnings": [],
        }
        metadata["asset_sha256"] = {
            path.name: hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(assets.iterdir())
            if path.is_file() and path.name != "metadata.json"
        }
        (assets / "metadata.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n")
    sys.stdout.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
