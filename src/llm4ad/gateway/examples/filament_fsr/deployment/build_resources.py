"""Download pinned resources and build the Android evaluator inside Docker."""

from __future__ import annotations

import argparse
import hashlib
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

FILAMENT_VERSION = "1.75.0"
ARCHIVES = {
    "host": (
        "filament-v1.75.0-linux.tgz",
        "https://github.com/google/filament/releases/download/v1.75.0/filament-v1.75.0-linux.tgz",
        "sha256",
        "c5d2e0f692e5fb98ed029a5a3a52c8174660d02844d5db5a804dc5264bbab6d1",
    ),
    "android": (
        "filament-v1.75.0-android-native.tgz",
        "https://github.com/google/filament/releases/download/v1.75.0/filament-v1.75.0-android-native.tgz",
        "sha256",
        "adbfc813270da0d22f6b5329e20a956570a1fe35041a860c538d984d75b26e86",
    ),
    "flip": (
        "flip_evaluator-1.7.tar.gz",
        "https://files.pythonhosted.org/packages/00/dc/39cc51468562899883b43d04b9754c634798e6f7f8ffcd3b984743da041c/flip_evaluator-1.7.tar.gz",
        "sha256",
        "88204ec5000fa90b26e00f6f21e8d73f18e5afac7e8a23cb0803b117b3da081b",
    ),
    "ndk": (
        "android-ndk-r27d-linux.zip",
        "https://dl.google.com/android/repository/android-ndk-r27d-linux.zip",
        "sha1",
        "22105e410cf29afcf163760cc95522b9fb981121",
    ),
}
SOURCE_PATHS = (
    "filament/src/materials/fsr",
    "third_party/stb",
    "libs/imagediff/include",
    "third_party/models/DamagedHelmet",
    "third_party/models/Fox",
)


def download(name: str, cache: Path) -> Path:
    """Reuse a verified archive or download its pinned official release.

    Args:
        name: Resource key from the pinned archive manifest.
        cache: Reusable download directory.

    Returns:
        Path to the checksum-verified archive.
    """
    filename, url, algorithm, expected = ARCHIVES[name]
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / filename
    if target.is_file():
        with target.open("rb") as stream:
            if hashlib.file_digest(stream, algorithm).hexdigest() == expected:
                return target
    print(f"Downloading {filename}", flush=True)
    partial = target.with_suffix(target.suffix + ".part")
    for attempt in range(4):
        offset = partial.stat().st_size if partial.is_file() else 0
        headers = {"User-Agent": "LLM4AD-Filament-Builder"}
        if offset:
            headers["Range"] = f"bytes={offset}-"
        request = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=180) as response:
                response_headers = getattr(response, "headers", {})
                content_range = response_headers.get("Content-Range", "")
                if getattr(response, "status", 200) == 206:
                    match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", content_range)
                    if match is None or int(match[1]) != offset:
                        partial.unlink(missing_ok=True)
                        raise OSError(f"Unexpected download range for {filename}")
                    size, mode = int(match[3]), "ab"
                else:
                    size = int(response_headers.get("Content-Length", 0))
                    mode = "wb"
                with partial.open(mode) as stream:
                    shutil.copyfileobj(response, stream)
            received = partial.stat().st_size
            if size and received != size:
                raise OSError(f"Incomplete download of {filename}: {received}/{size} bytes")
            with partial.open("rb") as stream:
                actual = hashlib.file_digest(stream, algorithm).hexdigest()
            if actual != expected:
                partial.unlink()
                raise ValueError(f"Checksum mismatch for {filename}: {actual}")
            partial.replace(target)
            return target
        except (OSError, ValueError) as error:
            if attempt == 3:
                raise
            print(f"Retrying {filename}: {error}", flush=True)
            time.sleep(attempt + 1)
    raise RuntimeError(f"Could not download {filename}")


def extract(archive: Path, destination: Path) -> None:
    """Extract an official single-root archive into a fresh resource directory.

    Args:
        archive: Checksum-verified ZIP or tar archive.
        destination: Resource directory that must not exist yet.
    """
    if destination.exists():
        raise FileExistsError(f"Refusing to overwrite {destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        root = Path(temporary)
        if archive.suffix == ".zip":
            subprocess.run(["unzip", "-q", str(archive), "-d", str(root)], check=True)
        else:
            with tarfile.open(archive) as stream:
                stream.extractall(root, filter="data")
        entries = list(root.iterdir())
        if len(entries) != 1 or not entries[0].is_dir():
            raise ValueError(f"Expected one top-level directory in {archive.name}")
        shutil.move(str(entries[0]), destination)


def build(case: Path, work: Path, cache: Path, ndk: Path, jobs: int) -> None:
    """Build the fixed evaluator without requiring a host compiler installation.

    Args:
        case: Filament SDK example containing CMakeLists.txt.
        work: Output directory copied into the runtime image.
        cache: BuildKit download cache.
        ndk: Build-stage-only Android NDK directory.
        jobs: Maximum concurrent compiler jobs.
    """
    resources = {
        "host": work / "sdk/host",
        "android": work / "sdk/android",
        "flip": work / "sdk/flip",
        "ndk": ndk,
    }
    for name, destination in resources.items():
        if not destination.exists():
            extract(download(name, cache), destination)
    source = work / "filament"
    if not source.exists():
        subprocess.run(
            [
                "git",
                "clone",
                "--depth",
                "1",
                "--branch",
                f"v{FILAMENT_VERSION}",
                "--filter=blob:none",
                "--sparse",
                "https://github.com/google/filament.git",
                str(source),
            ],
            check=True,
        )
        subprocess.run(
            ["git", "-C", str(source), "sparse-checkout", "set", *SOURCE_PATHS], check=True
        )
    output = work / "build-android"
    subprocess.run(
        [
            "cmake",
            "-S",
            str(case),
            "-B",
            str(output),
            "-G",
            "Ninja",
            f"-DCMAKE_TOOLCHAIN_FILE={ndk}/build/cmake/android.toolchain.cmake",
            "-DANDROID_ABI=arm64-v8a",
            "-DANDROID_PLATFORM=android-24",
            "-DANDROID_STL=c++_static",
            "-DCMAKE_BUILD_TYPE=Release",
            f"-DFILAMENT_SDK={resources['android']}",
            f"-DFILAMENT_SOURCE={source}",
            f"-DFILAMENT_HOST_TOOLS={resources['host']}/bin",
            f"-DFILAMENT_FLIP_INCLUDE={resources['flip']}/src/cpp",
        ],
        check=True,
    )
    subprocess.run(["cmake", "--build", str(output), "--parallel", str(jobs)], check=True)
    print("Filament Android evaluator and stock material are ready.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", type=Path, required=True)
    parser.add_argument("--work", type=Path, default=Path("/opt/filament"))
    parser.add_argument("--cache", type=Path, default=Path("/root/.cache/filament"))
    parser.add_argument("--ndk", type=Path, default=Path("/opt/android-ndk"))
    parser.add_argument("--jobs", type=int, default=2)
    options = parser.parse_args()
    if options.jobs < 1:
        parser.error("--jobs must be at least 1")
    build(
        options.case.resolve(),
        options.work.resolve(),
        options.cache.resolve(),
        options.ndk.resolve(),
        options.jobs,
    )
