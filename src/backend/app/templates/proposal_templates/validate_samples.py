"""Accept bundled conference templates using the actual offline rendering worker."""

from __future__ import annotations

import argparse
import ast
import hashlib
import importlib.metadata
import json
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

_CONFERENCES = ("acl", "ieee", "icml", "iclr", "neurips")
_UPSTREAM_WARNINGS = {
    "icml": {
        "adding strings and types is deprecated",
        "this return unconditionally discards the content before it",
    }
}


def _check_result(template_id: str, result: dict, pdf: bytes | None) -> None:
    """Reject failures and all diagnostics except explicitly recorded upstream warnings."""
    accepted = _UPSTREAM_WARNINGS.get(template_id, set())
    if (
        result["status"] != "ready"
        or pdf is None
        or any(item["severity"] != "warning" or item["message"] not in accepted for item in result["diagnostics"])
    ):
        raise AssertionError(json.dumps(result, ensure_ascii=False))


def _adapter(repository: Path, template_id: str) -> str:
    """Load the actual catalog adapter without connecting to backend services.

    Args:
        repository: Repository containing the application's catalog service.
        template_id: Reviewed conference template to exercise.

    Returns:
        The application's literal Markdown wrapper for the acceptance metadata.
    """
    source = repository / "src/backend/app/services/paper_templates.py"
    tree = ast.parse(source.read_text())
    functions = [
        node
        for node in tree.body
        if isinstance(node, ast.FunctionDef) and node.name in {"markdown_wrapper", "_project_path"}
    ]
    module = ast.Module(
        body=[ast.ImportFrom(module="__future__", names=[ast.alias(name="annotations")], level=0), *functions],
        type_ignores=[],
    )
    namespace = {
        "json": json,
        "_TEMPLATE_IDS": _CONFERENCES,
        "safe_archive_path": runpy.run_path(str(source.with_name("paper_archives.py")))["safe_archive_path"],
    }
    exec(compile(ast.fix_missing_locations(module), str(source), "exec"), namespace)
    template = SimpleNamespace(
        id=template_id,
        parameters=SimpleNamespace(
            title='Offline sample "] #read("/etc/passwd")', authors=["Example Author", "作者乙"]
        ),
    )
    return namespace["markdown_wrapper"](template)


def _inspect_pdf(pdf: bytes, markers: list[str]) -> dict:
    """Measure real output pages, extractable text and embedded font identities.

    Args:
        pdf: Bytes returned by the sandboxed compiler.
        markers: Literal fixture text that must survive rendering.

    Returns:
        Measured pages, verified markers and the embedded-font report.
    """
    if not pdf.startswith(b"%PDF-"):
        raise AssertionError("The worker did not produce a PDF")
    with tempfile.TemporaryDirectory(prefix="llm4ad-conference-pdf-") as temporary:
        path = Path(temporary) / "sample.pdf"
        path.write_bytes(pdf)
        text = subprocess.check_output(["pdftotext", str(path), "-"], text=True)
        compact = re.sub(r"\s+", "", text).casefold()
        for marker in markers:
            if re.sub(r"\s+", "", marker).casefold() not in compact:
                raise AssertionError(f"PDF text marker missing: {marker}")
        info = subprocess.check_output(["pdfinfo", str(path)], text=True)
        fonts = subprocess.check_output(["pdffonts", str(path)], text=True)
        if "TeXGyreTermes" not in fonts:
            raise AssertionError("The upstream's required serif font was not embedded")
        return {
            "pages": int(re.search(r"^Pages:\s+(\d+)", info, re.MULTILINE).group(1)),
            "text_markers": markers,
            "embedded_fonts": fonts.splitlines(),
        }


def validate_template(assets: Path, template_id: str, *, write: bool) -> dict:
    """Compile native and Markdown samples in fresh roots with empty package caches.

    Args:
        assets: Directory containing the curated template catalog.
        template_id: Reviewed template identifier.
        write: Whether to save accepted PDF, thumbnail and digest manifest.

    Returns:
        The measured acceptance report; failures never mark a template verified.
    """
    repository = assets.parents[4]
    helper = runpy.run_path(str(assets / "simple-paper/validate_sample.py"))
    worker, fonts = helper["application_worker"](repository)
    directory = assets / template_id
    metadata = json.loads((directory / "metadata.json").read_text())
    if metadata["dependencies"]["remote_packages"]:
        raise AssertionError("Runtime package downloads are not supported")
    for font in metadata["dependencies"]["fonts"]:
        if not any(
            (path / font["file"]).is_file()
            and hashlib.sha256((path / font["file"]).read_bytes()).hexdigest() == font["sha256"]
            for path in fonts
        ):
            raise AssertionError(f"Required pinned font is unavailable: {font['file']}")
    resources = {
        path.relative_to(directory).as_posix(): path.read_bytes()
        for path in directory.rglob("*")
        if path.is_file() and path.suffix not in {".pdf", ".png"}
    }
    native, pdf = helper["run_worker"](worker, resources, fonts)
    _check_result(template_id, native, pdf)
    native_report = _inspect_pdf(pdf, metadata["sample"].get("text_markers", []))
    native_report["warnings"] = native["diagnostics"]
    image = next(path for path in metadata["sample"]["resources"] if path.endswith(".svg"))
    markdown = (
        "# Offline Markdown acceptance\n\n"
        "中文正文和作者信息必须保留。This sample is not experimental evidence.\n\n"
        "## Mathematical expression\n\n"
        "$f(x) = x^2 + \\alpha$.\n\n"
        "| Method | Result |\n|---|---|\n| Baseline | Reference |\n| Candidate | Measured |\n\n"
        f"![Sample diagram]({image})\n\n"
        "Citation [@sample2024].\n"
    ).encode()
    project = {
        f"styles/templates/{template_id}/{path}": resources[path]
        for path in metadata["style_paths"]
        if path not in {"metadata.json", "validation.json"}
    }
    project.update(
        {
            "sample.md": markdown,
            "references.bib": resources["sample-references.bib"],
            image: resources[image],
        }
    )
    wrapper = _adapter(repository, template_id)
    converted, converted_pdf = helper["run_worker"](
        worker, project, fonts, entry="sample.md", wrapper=wrapper, legacy_bibliography=True
    )
    _check_result(template_id, converted, converted_pdf)
    markdown_report = _inspect_pdf(converted_pdf, ["Offline Markdown acceptance", "中文正文", "作者乙", "/etc/passwd"])
    markdown_report["warnings"] = converted["diagnostics"]
    report = {
        "status": "passed",
        "typst_python_version": importlib.metadata.version("typst"),
        "worker_sha256": hashlib.sha256(worker.encode()).hexdigest(),
        "adapter_sha256": hashlib.sha256(wrapper.encode()).hexdigest(),
        "isolation": {
            "actual_application_worker": True,
            "fresh_root_and_empty_cache": True,
            "ignore_system_fonts": True,
            "network_blocked": True,
        },
        "native": native_report,
        "markdown": markdown_report,
    }
    if write:
        (directory / "sample.pdf").write_bytes(pdf)
        subprocess.run(
            [
                "pdftoppm",
                "-f",
                "1",
                "-singlefile",
                "-scale-to",
                "640",
                "-png",
                str(directory / "sample.pdf"),
                str(directory / "sample"),
            ],
            check=True,
            timeout=20,
        )
        (directory / "validation.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        metadata["verified"] = True
        metadata["sample"]["pages"] = native_report["pages"]
        metadata["asset_sha256"] = {
            path: hashlib.sha256((directory / path).read_bytes()).hexdigest()
            for path in sorted(
                {
                    *metadata["style_paths"],
                    *metadata["sample"]["resources"],
                    "sample.typ",
                    "sample.pdf",
                    "sample.png",
                    "validation.json",
                }
                - {"metadata.json"}
            )
        }
        (directory / "metadata.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n")
    return report


def main() -> None:
    """Validate selected complete templates with the locked compiler and converter."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("templates", nargs="*", choices=_CONFERENCES)
    parser.add_argument("--write-samples", action="store_true")
    args = parser.parse_args()
    if importlib.metadata.version("typst") != "0.13.7" or shutil.which("pandoc") is None:
        raise RuntimeError("Acceptance requires the locked Typst 0.13.7 binding and Pandoc")
    for template_id in args.templates or _CONFERENCES:
        report = validate_template(Path(__file__).resolve().parent, template_id, write=args.write_samples)
        sys.stdout.write(json.dumps({"template": template_id, "report": report}, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
