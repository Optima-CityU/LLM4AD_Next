"""Verify the pinned resource downloader used by the existing Filament image."""

import hashlib
import io

import pytest

from llm4ad.gateway.examples.filament_fsr.deployment import build_resources

pytestmark = pytest.mark.unit


class Response(io.BytesIO):
    """Provide the HTTP metadata needed by the resource downloader."""

    def __init__(self, data, *, status=200, headers=None):
        """Initialize the fake response.

        Args:
            data: Bytes returned by the response body.
            status: HTTP response status code.
            headers: Optional HTTP response headers.
        """
        super().__init__(data)
        self.status = status
        self.headers = headers or {}


def test_verified_download_is_reused_without_network(tmp_path, monkeypatch):
    """Keep a valid build cache from fetching the same pinned release again."""
    archive = b"verified archive"
    monkeypatch.setattr(
        build_resources,
        "ARCHIVES",
        {
            "fixture": (
                "sdk.tgz",
                "https://example.org/sdk.tgz",
                "sha256",
                hashlib.sha256(archive).hexdigest(),
            )
        },
    )
    (tmp_path / "sdk.tgz").write_bytes(archive)
    monkeypatch.setattr(
        build_resources.urllib.request,
        "urlopen",
        lambda *args, **kwargs: pytest.fail("unexpected download"),
    )
    assert build_resources.download("fixture", tmp_path).read_bytes() == archive


def test_truncated_download_resumes_and_checks_the_complete_archive(tmp_path, monkeypatch):
    """Resume from the received byte count after a truncated HTTP response."""
    archive = b"abcdef"
    monkeypatch.setattr(
        build_resources,
        "ARCHIVES",
        {
            "fixture": (
                "sdk.tgz",
                "https://example.org/sdk.tgz",
                "sha256",
                hashlib.sha256(archive).hexdigest(),
            )
        },
    )
    monkeypatch.setattr(build_resources.time, "sleep", lambda _seconds: None)
    requests = []

    def fetch(request, timeout):
        requests.append(request)
        if len(requests) == 1:
            return Response(b"abc", headers={"Content-Length": "6"})
        assert request.get_header("Range") == "bytes=3-"
        return Response(b"def", status=206, headers={"Content-Range": "bytes 3-5/6"})

    monkeypatch.setattr(build_resources.urllib.request, "urlopen", fetch)
    assert build_resources.download("fixture", tmp_path).read_bytes() == archive
    assert len(requests) == 2
    assert not (tmp_path / "sdk.tgz.part").exists()


def test_checksum_mismatch_never_produces_a_release_archive(tmp_path, monkeypatch):
    """Reject corrupt data after bounded retries instead of caching it as a release."""
    monkeypatch.setattr(
        build_resources,
        "ARCHIVES",
        {"fixture": ("sdk.tgz", "https://example.org/sdk.tgz", "sha256", "0" * 64)},
    )
    monkeypatch.setattr(build_resources.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(
        build_resources.urllib.request, "urlopen", lambda *args, **kwargs: Response(b"corrupt")
    )
    with pytest.raises(ValueError, match="Checksum mismatch"):
        build_resources.download("fixture", tmp_path)
    assert not (tmp_path / "sdk.tgz").exists()
