"""Validate real template samples using the application's isolated Typst worker."""

from __future__ import annotations

import argparse
import ast
import errno
import hashlib
import importlib.metadata
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def application_worker(repository: Path) -> tuple[str, list[Path]]:
    """Load only the trusted worker and font resolver without backend API imports.

    Args:
        repository: Repository root containing the actual rendering service.

    Returns:
        Application worker source and resolved bundled font directories.
    """
    renderer = repository / "src/backend/app/services/paper_rendering.py"
    tree = ast.parse(renderer.read_text(encoding="utf-8"))
    namespace = {"__file__": str(renderer), "os": os, "Path": Path}
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == "_font_paths":
            exec(compile(ast.Module(body=[node], type_ignores=[]), str(renderer), "exec"), namespace)
        if isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "_RENDER_WORKER" for target in node.targets
        ):
            worker = ast.literal_eval(node.value)
    fonts = namespace["_font_paths"]()
    if not fonts:
        raise RuntimeError("Provision the existing pinned bundled fonts before validation")
    return worker, fonts


def run_worker(
    worker: str,
    resources: dict[str, bytes],
    fonts: list[Path],
    *,
    entry: str = "sample.typ",
    wrapper: str = "",
    legacy_bibliography: bool = False,
) -> tuple[dict, bytes | None]:
    """Compile a fresh source snapshot under the application's isolation controls.

    Args:
        worker: Actual application worker source, not a replacement compiler.
        resources: Trusted fixture resources, including the selected entry.
        fonts: Explicit application font directories; system fonts remain disabled.
        entry: Native Typst or Markdown sample to compile.
        wrapper: The actual catalog adapter for a Markdown sample.
        legacy_bibliography: Whether to append the single-file bibliography.

    Returns:
        Worker result and real PDF bytes if compilation succeeded.
    """
    with tempfile.TemporaryDirectory(prefix="llm4ad-template-acceptance-") as temporary:
        base = Path(temporary)
        root, output, state = (base / name for name in ("source", "build", "state"))
        for directory in (root, output, state):
            directory.mkdir()
        (base / "outside-secret.txt").write_text("ROOT_ESCAPE_MUST_NOT_RENDER", encoding="utf-8")
        for name, content in resources.items():
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        job = {
            "root": str(root),
            "entry": entry,
            "entries": [entry],
            "wrapper": wrapper,
            "allowed_adapter_imports": [],
            "document_title": "",
            "typography": "",
            "legacy_bibliography": legacy_bibliography,
            "output": str(output),
            "state": str(state),
            "pandoc": shutil.which("pandoc"),
            "fonts": [str(path) for path in fonts],
            "timeout": 30,
            "generated_name": ".generated.typ",
        }
        services = Path(__file__).resolve().parents[3] / "services"
        if (services / "paper_document.py").is_file():
            import runpy

            document = runpy.run_path(str(services / "paper_document.py"))
            job.update(
                layout_plan=document["normalize_layout_plan"](None),
                document_module=str(services / "paper_document.py"),
                pdf_checks_module=str(services / "paper_pdf_checks.py"),
            )
        environment = {
            "PATH": os.defpath,
            "HOME": str(state),
            "XDG_CACHE_HOME": str(state),
            "XDG_DATA_HOME": str(state),
            "TMPDIR": str(state),
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
            "SOURCE_DATE_EPOCH": "0",
        }
        process = subprocess.run(
            [sys.executable, "-I", "-c", worker],
            input=json.dumps(job).encode(),
            cwd=root,
            env=environment,
            capture_output=True,
            timeout=35,
            check=True,
        )
        result = json.loads(process.stdout)
        pdf = output / "proposal.pdf"
        return result, pdf.read_bytes() if pdf.exists() else None


def inspect_pdf(pdf: bytes, expected: list[str]) -> dict:
    """Inspect real PDF pages, extractable Chinese text and embedded font names.

    Args:
        pdf: Actual worker output bytes.
        expected: Text markers that must survive compilation and extraction.

    Returns:
        Measured page count, embedded-font report and successful text markers.
    """
    if not pdf.startswith(b"%PDF-"):
        raise AssertionError("Worker did not return a real PDF")
    with tempfile.TemporaryDirectory(prefix="llm4ad-template-pdf-") as temporary:
        path = Path(temporary) / "sample.pdf"
        path.write_bytes(pdf)
        text = subprocess.check_output(["pdftotext", str(path), "-"], text=True)
        compact = re.sub(r"\s+", "", text).casefold()
        for marker in expected:
            if re.sub(r"\s+", "", marker).casefold() not in compact:
                raise AssertionError(f"PDF text marker missing: {marker}")
        info = subprocess.check_output(["pdfinfo", str(path)], text=True)
        pages = int(re.search(r"^Pages:\s+(\d+)", info, re.MULTILINE).group(1))
        font_report = subprocess.check_output(["pdffonts", str(path)], text=True)
        if "NotoSerifCJKsc" not in font_report or "LibertinusSerif" not in font_report:
            raise AssertionError("Expected licensed fonts were not embedded")
        return {"pages": pages, "text_markers": expected, "embedded_fonts": font_report.splitlines()}


def main() -> None:
    """Run offline acceptance and optionally regenerate the bundled sample outputs."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write-samples", action="store_true")
    args = parser.parse_args()
    assets = Path(__file__).resolve().parent
    repository = assets.parents[5]
    worker, fonts = application_worker(repository)
    if importlib.metadata.version("typst") != "0.13.7":
        raise RuntimeError("Use the backend lockfile's typst==0.13.7 binding")

    sandbox_tree = ast.parse(worker)
    sandbox = next(
        node for node in sandbox_tree.body if isinstance(node, ast.FunctionDef) and node.name == "isolate_network"
    )
    probe = "import ctypes, errno, sys, socket\n" + ast.unparse(sandbox) + "\nisolate_network()\n"
    probe += "try:\n socket.socket()\nexcept OSError as exc:\n assert exc.errno == errno.EPERM\nelse:\n raise AssertionError('Networking not blocked')\n"
    subprocess.run([sys.executable, "-I", "-c", probe], check=True, capture_output=True, timeout=10)
    traversal, traversal_pdf = run_worker(worker, {"sample.typ": b'#read("../outside-secret.txt")'}, fonts)
    assert traversal["status"] == "failed" and traversal_pdf is None
    assert "outside" in json.dumps(traversal).lower() or "access denied" in json.dumps(traversal).lower()

    report = {
        "status": "passed",
        "typst_python_version": importlib.metadata.version("typst"),
        "worker_sha256": hashlib.sha256(worker.encode()).hexdigest(),
        "isolation": {
            "actual_application_worker": True,
            "fresh_root_and_empty_cache": True,
            "ignore_system_fonts": True,
            "socket_denied_errno": errno.EPERM,
            "parent_path_read_denied": True,
            "worker_timeout_seconds": 35,
        },
        "samples": {},
    }
    converter = shutil.which("pandoc")
    if converter:
        report["pandoc"] = {
            "version": subprocess.check_output([converter, "--version"], text=True).splitlines()[0],
            "sha256": hashlib.sha256(Path(converter).read_bytes()).hexdigest(),
            "used_for_native_typst_fixture": False,
        }
    cases = [
        (
            assets,
            ["simplepaper.typ", "sample.typ", "sample-image.svg", "sample-references.bib"],
            ["SimplePaper中文学术排版示例", "模板样例", "数学表达与文内引用", "内容类型", "参考来源", "1bitbool"],
        ),
        (
            assets.parent / "nsfc",
            ["nsfc-proposal.typ", "sample.typ"],
            ["NSFC 兼容排版样例", "模板样例", "立项依据", "研究内容", "研究基础"],
        ),
    ]
    for directory, names, markers in cases:
        result, pdf = run_worker(worker, {name: (directory / name).read_bytes() for name in names}, fonts)
        if result["status"] != "ready" or pdf is None:
            raise AssertionError(json.dumps(result, ensure_ascii=False))
        if result["diagnostics"]:
            raise AssertionError(json.dumps(result, ensure_ascii=False))
        measured = inspect_pdf(pdf, markers)
        measured["warnings"] = result["diagnostics"]
        measured["fixture_sha256"] = {
            name: hashlib.sha256((directory / name).read_bytes()).hexdigest() for name in names
        }
        report["samples"][directory.name] = measured
        if directory == assets:
            assert measured["pages"] >= 2
            assert "DejaVuSansMono" in "\n".join(measured["embedded_fonts"])
            assert "NewCM" in "\n".join(measured["embedded_fonts"])
        if args.write_samples:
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
    if args.write_samples:
        (assets / "validation.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    sys.stdout.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
