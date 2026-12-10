"""Verify native path evidence, USB connections and candidate material routing."""

import platform
import shutil
import subprocess
from pathlib import Path

import pytest

from llm4ad.gateway.examples.filament_fsr import evaluator
from llm4ad.gateway.sdk.errors import EvaluationUnavailableError

pytestmark = pytest.mark.unit


@pytest.mark.parametrize("serial", ["USB_FIXTURE_123", "127.0.0.1:5555"])
def test_authorized_usb_and_wireless_devices_use_the_same_adb_transport(monkeypatch, serial):
    """Use the configured ADB server for either an authorized USB or network device."""
    calls = []

    def run(*command, **kwargs):
        calls.append(command)
        return "device\n"

    monkeypatch.setenv("FILAMENT_ADB_PORT", "15037")
    monkeypatch.setattr(evaluator, "run", run)
    assert evaluator.connect_device(serial) == ("adb", "-P", "15037", "-s", serial)
    assert calls == [("adb", "-P", "15037", "-s", serial, "get-state")]


def test_offline_usb_device_is_not_treated_as_a_network_address(monkeypatch):
    """Report a disconnected USB phone without attempting a TCP connection."""
    calls = []

    def run(*command, **kwargs):
        calls.append(command)
        raise EvaluationUnavailableError("device offline")

    monkeypatch.setattr(evaluator, "run", run)
    with pytest.raises(EvaluationUnavailableError, match="offline"):
        evaluator.connect_device("USB_FIXTURE_123")
    assert len(calls) == 1 and calls[0][-1] == "get-state"


@pytest.mark.parametrize("path", ["single", "split"])
def test_timings_require_native_path_evidence(path):
    """Keep 120 ordered timings bound to the material path actually executed."""
    header = f"BACKEND Vulkan\nMODE fsr\nSCENE Fox\nEASU_PACKAGE candidate\nEASU_PATH {path}\n"
    samples = "".join(f"GPU_FRAME_NS {index} 1000000\n" for index in range(32, 152))
    assert evaluator.gpu_timings(header + samples, "Fox", "candidate") == [1.0] * 120
    with pytest.raises(EvaluationUnavailableError, match="material path"):
        evaluator.gpu_timings(
            header.replace(f"EASU_PATH {path}\n", "") + samples, "Fox", "candidate"
        )


@pytest.mark.parametrize(
    "single,split,path,expected",
    [
        (True, False, "single", True),
        (True, False, "split", False),
        (True, True, "split", True),
        (False, True, "single", False),
        (False, True, "split", False),
    ],
)
def test_only_executed_materials_determine_whether_gpu_code_is_unchanged(
    single, split, path, expected
):
    """Prevent edits to an unused split variant from receiving credit for timing noise."""
    assert evaluator.active_shaders_identical({"single": single, "split": split}, path) is expected


@pytest.fixture(scope="module")
def material_harness(tmp_path_factory):
    """Compile the production material selector with a minimal recording builder."""
    compiler = shutil.which("g++")
    if platform.system() != "Linux" or compiler is None:
        pytest.skip("The native material harness requires Linux and g++")
    root = tmp_path_factory.mktemp("filament-material-selector")
    (root / "filament").mkdir()
    (root / "filament/Material.h").write_text(
        "namespace filament { struct Material { struct Builder {}; }; }\n"
    )
    (root / "stock.S").write_text(
        ".section .rodata\n.global fsr_original\n.global fsr_original_end\n"
        "fsr_original:\n.byte 1,2,3\nfsr_original_end:\n"
        ".global fsr_split_original\n.global fsr_split_original_end\n"
        "fsr_split_original:\n.byte 4,5\nfsr_split_original_end:\n"
        '.section .note.GNU-stack,"",@progbits\n'
    )
    (root / "harness.cpp").write_text(r"""
#include <filament/Material.h>
#include <cstddef>
#include <cstdint>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>
using Builder = filament::Material::Builder;
extern "C" const std::uint8_t fsr_original[], fsr_split_original[];
Builder& record(Builder*, const void*, std::size_t)
    asm("__real__ZN8filament8Material7Builder7packageEPKvm");
Builder& package(Builder*, const void*, std::size_t)
    asm("__wrap__ZN8filament8Material7Builder7packageEPKvm");
void load_candidate_material(const char*, const char*);
void verify_easu_material(bool);
std::vector<std::string> received;
Builder& record(Builder* builder, const void* data, std::size_t size) {
    received.emplace_back(static_cast<const char*>(data), size);
    return *builder;
}
int main(int argc, char** argv) {
    try {
        const std::string path = argv[1];
        const bool candidate = std::string(argv[2]) == "candidate";
        if (candidate) load_candidate_material(argv[3], argv[4]);
        Builder builder;
        if (path == "split") {
            package(&builder, fsr_split_original, 2);
            const std::string expected = candidate ? "new-split" : std::string("\4\5", 2);
            if (received.back() != expected) throw std::runtime_error("split candidate was not used");
        }
        if (path != "native") {
            package(&builder, fsr_original, 3);
            const std::string expected = candidate ? "new-single" : std::string("\1\2\3", 3);
            if (received.back() != expected) throw std::runtime_error("single candidate was not used");
        }
        package(&builder, "other", 5);
        if (received.back() != "other") throw std::runtime_error("unrelated material was modified");
        verify_easu_material(path != "native");
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what();
        return 1;
    }
}
""")
    binary = root / "harness"
    source = Path(evaluator.__file__).parent / "select_material.cpp"
    result = subprocess.run(
        [
            compiler,
            "-std=c++17",
            "-I",
            str(root),
            str(root / "harness.cpp"),
            str(source),
            str(root / "stock.S"),
            "-o",
            str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    (root / "single.filamat").write_text("new-single")
    (root / "split.filamat").write_text("new-split")
    return binary, root


@pytest.mark.parametrize(
    "path,variant",
    [
        ("single", "stock"),
        ("single", "candidate"),
        ("split", "stock"),
        ("split", "candidate"),
        ("native", "stock"),
    ],
)
def test_native_selector_substitutes_each_material_used_by_the_renderer(
    material_harness, path, variant
):
    """Exercise the actual C++ wrapper for both paths and the native reference."""
    binary, root = material_harness
    result = subprocess.run(
        [str(binary), path, variant, str(root / "single.filamat"), str(root / "split.filamat")],
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr
    assert f"EASU_PATH {path}" in result.stdout
