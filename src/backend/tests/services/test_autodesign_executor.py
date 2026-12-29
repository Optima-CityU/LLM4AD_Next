"""Offline SDK, disposable job boundary, output validation and real Docker smoke tests."""

import base64
import io
import json
import os
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

import pytest
from docker.errors import APIError, ImageNotFound, NotFound
from fastapi import HTTPException
from PIL import Image

from app.services import container_runtime
from app.services.autodesign_analysis import executor
from app.services.autodesign_analysis import llm4ad_analysis as sdk
from app.services.container_runtime import ContainerJobResult, ContainerJobStatus


def _snapshot(root: Path) -> Path:
    data = root / "snapshot"
    checkpoint = "llm4ad/run/checkpoints/iga_checkpoint_gen_9_hash.json"
    for index, side in enumerate(("current", "comparison")):
        target = data / side
        path = target / "run" / checkpoint
        path.parent.mkdir(parents=True)
        path.write_text('{"generation":9,"metadata":{"islands":[1,2,3]}}')
        (target / "input").mkdir()
        (target / "input/main.py").write_text(f"value = {index}\n")
        (target / "manifest.json").write_text(
            json.dumps({"files": [{"area": "input", "path": "main.py"}, {"area": "run", "path": checkpoint}]})
        )
        (target / "dataset.json").write_text(
            json.dumps(
                {
                    "generation": 9,
                    "partial": True,
                    "config": {"key": "[redacted]"},
                    "best_id": "b",
                    "history": [{"generation": 9, "avg_score": 3}],
                    "islands": [{"island_id": 1}],
                    "candidates": [
                        {"id": "a", "score": 2},
                        {"id": "b", "score": 4, "parent_ids": ["a"], "metrics": {"latency": 30}},
                    ],
                    "checkpoints": [{"path": checkpoint, "generation": 9}],
                    "failures": ["missing sample"],
                }
            )
        )
    for path in (data, *data.rglob("*")):
        path.chmod(0o755 if path.is_dir() else 0o644)
    return data


def _wire(**records: bytes) -> bytes:
    values = {"stdout": b"", "stderr": b"", **records}
    return b"".join(key.encode() + b"\t" + base64.b64encode(value) + b"\n" for key, value in values.items())


def test_sdk_reads_only_selected_measurements_and_files(tmp_path, monkeypatch):
    """Keep recorded scores, raw metrics, lineage and evidence distinct."""
    data = _snapshot(tmp_path)
    monkeypatch.setattr(sdk, "_DATA", data)
    exp = sdk.Experiment.current()
    assert exp.summary()["partial"] and exp.summary()["counts"]["candidates"] == 2
    assert exp.metadata()["files"] == exp.files()
    assert exp.config() == {"key": "[redacted]"}
    assert exp.latest_checkpoint()["metadata"]["islands"] == [1, 2, 3]
    assert exp.best()["score"] == 4 and exp.evaluations()[1]["metric.latency"] == 30
    assert exp.history()[0]["avg_score"] == 3
    assert exp.lineage() == [{"parent_id": "a", "child_id": "b"}]
    assert exp.failures() == ["missing sample"] and exp.logs() == []
    assert exp.islands() == [{"island_id": 1}]
    assert exp.files("input") == [{"area": "input", "path": "main.py"}]
    diff = exp.code_diff("main.py", "main.py", "input", other=sdk.Experiment.comparison())
    assert "-value = 0" in diff and "+value = 1" in diff
    with pytest.raises(FileNotFoundError):
        exp.open("../manifest.json")
    with pytest.raises(ValueError):
        exp.open("main.py", "input", "w")
    with exp.open("main.py", "input", "rb") as file:
        assert file.read() == b"value = 0\n"
    exp.data["checkpoints"] = []
    with pytest.raises(FileNotFoundError):
        exp.latest_checkpoint()


def test_sdk_dataframe_projection(tmp_path, monkeypatch):
    """Support tabular analysis without requiring pandas for standard-library scripts."""
    pytest.importorskip("pandas")
    monkeypatch.setattr(sdk, "_DATA", _snapshot(tmp_path))
    exp = sdk.Experiment.current()
    assert exp.candidates(as_frame=True)["score"].mean() == 3
    assert exp.evaluations(as_frame=True).iloc[1]["metric.latency"] == 30


@pytest.fixture
def image(monkeypatch):
    """Keep all unit tests independent of a live Docker daemon."""
    image = SimpleNamespace(id="sha256:first", attrs={"Config": {}})
    monkeypatch.setattr(
        executor, "get_docker_client", lambda: SimpleNamespace(images=SimpleNamespace(get=lambda _: image))
    )
    monkeypatch.setattr(container_runtime, "get_docker_client", object)
    return image


def test_policy_and_cleanup(tmp_path, monkeypatch, image):
    """Pin runtime identity and keep the host file delivery outside the snapshot."""
    data = _snapshot(tmp_path)
    identity = executor.environment_id()
    image.id = "sha256:second"
    assert executor.environment_id() != identity
    cancel = threading.Event()

    def run(job, **_):
        options = job._build_run_kwargs()
        assert options["image"] == image.id
        assert options["command"][-1] == "14" and job.spec.timeout == 12
        assert options["cap_drop"] == ["ALL"] and options["security_opt"] == ["no-new-privileges"]
        assert options["network"] == "none" and options["user"] == "65534:65534"
        assert not options["environment"] and not options["use_config_proxy"]
        assert options["read_only"] and options["pids_limit"] == 128
        assert options["nano_cpus"] == 2_000_000_000
        assert int(options["mem_limit"]) == int(options["memswap_limit"]) == 2 * 1024**3
        assert set(options["tmpfs"]) == {"/tmp", "/analysis/output"}
        assert "secret" not in str(options) and "docker.sock" not in str(options)
        paths = {v["bind"]: Path(k) for k, v in options["volumes"].items()}
        assert set(paths) == {"/analysis/data", "/analysis/runtime", "/analysis/response"}
        assert paths["/analysis/data"] == data
        assert (paths["/analysis/runtime"] / "script.py").read_text() == "print('secret')"
        assert (paths["/analysis/runtime"] / "llm4ad_analysis.py").is_file()
        assert all(
            option["mode"] == ("rw" if option["bind"] == "/analysis/response" else "ro")
            for option in options["volumes"].values()
        )
        assert paths["/analysis/response"].is_file()
        assert not job._callbacks.check_cancelled()
        paths["/analysis/response"].write_bytes(_wire(stdout=b"ok", **{"trend.csv": b"n\n4\n"}))
        return ContainerJobResult(ContainerJobStatus.COMPLETED, 0)

    monkeypatch.setattr(executor._AnalysisJob, "run", run)
    result = executor.execute(data, "print('secret')", 12, cancel)
    assert result == {
        "status": "completed",
        "stdout": "ok",
        "stderr": "",
        "files": {"trend.csv": b"n\n4\n"},
        "exit_code": 0,
    }
    assert list(tmp_path.iterdir()) == [data]


@pytest.mark.parametrize(
    "mismatch", [None, "name", "llm4ad.analysis-job", "llm4ad.agent-role", "llm4ad.managed-by", "gone"]
)
def test_failed_start_only_removes_its_own_container(tmp_path, monkeypatch, image, mismatch):
    """Recover the create/start gap without deleting a name collision or masking the failure."""
    data = _snapshot(tmp_path)
    created = {}
    removed = []

    def run(**options):
        created.update(options)
        raise APIError("private startup failure")

    def get(name):
        assert name == created["name"] and name.startswith("llm4ad-analysis-")
        labels = created["labels"].copy()
        assert labels["llm4ad.analysis-job"] not in name
        if mismatch == "gone":
            raise NotFound("No container")
        if mismatch == "name":
            name += "-other"
        elif mismatch:
            labels[mismatch] = "other"
        return SimpleNamespace(name=name, labels=labels, remove=lambda **options: removed.append(options))

    client = SimpleNamespace(images=SimpleNamespace(get=lambda _: image), containers=SimpleNamespace(run=run, get=get))
    monkeypatch.setattr(container_runtime, "get_docker_client", lambda: client)
    with pytest.raises(HTTPException) as error:
        executor.execute(data, "pass", 12)
    assert error.value.status_code == 503 and "private" not in error.value.detail
    assert isinstance(error.value.__cause__, APIError) and error.value.__cause__.args[0] == "private startup failure"
    assert removed == ([{"force": True, "v": True}] if mismatch is None else [])
    assert list(tmp_path.iterdir()) == [data]


@pytest.mark.parametrize("delivered", [True, False])
@pytest.mark.usefixtures("image")
def test_watchdog_and_script_exit_are_distinct(tmp_path, monkeypatch, delivered):
    """A user script may itself exit with the same code as the watchdog."""
    data = _snapshot(tmp_path)

    def run(job, **_):
        if delivered:
            path = next(key for key, target in job.spec.mounts.items() if target == "/analysis/response")
            Path(path).write_bytes(_wire(stderr=b"script failed"))
        return ContainerJobResult(ContainerJobStatus.FAILED, sdk.TIMEOUT_EXIT_CODE)

    monkeypatch.setattr(executor._AnalysisJob, "run", run)
    result = executor.execute(data, "pass", 12)
    assert result["status"] == ("failed" if delivered else "timed_out")
    assert not result["files"] and list(tmp_path.iterdir()) == [data]


@pytest.mark.parametrize(
    ("status", "expected"),
    [
        (ContainerJobStatus.CANCELLED, "cancelled"),
        (ContainerJobStatus.TIMED_OUT, "timed_out"),
        (ContainerJobStatus.OOM, "failed"),
    ],
)
@pytest.mark.usefixtures("image")
def test_nonterminal_output_is_discarded(tmp_path, monkeypatch, status, expected):
    """Cleanup must also run on timeouts, cancellation and memory exhaustion."""
    data = _snapshot(tmp_path)
    monkeypatch.setattr(executor._AnalysisJob, "run", lambda *_a, **_kw: ContainerJobResult(status, -1))
    result = executor.execute(data, "pass", 12)
    assert result["status"] == expected and result["stderr"] and not result["files"]
    assert list(tmp_path.iterdir()) == [data]


def test_infrastructure_fails_closed(tmp_path, monkeypatch, image):
    """Never fall back to executing the source on the backend."""
    data = _snapshot(tmp_path)
    image.attrs["Config"]["Volumes"] = {"/outside": {}}
    with pytest.raises(HTTPException) as error:
        executor.execute(data, "pass", 12)
    assert error.value.status_code == 503
    image.attrs["Config"].clear()

    def missing(*_args, **_kwargs):
        raise ImageNotFound("private image name")

    monkeypatch.setattr(executor._AnalysisJob, "run", missing)
    with pytest.raises(HTTPException) as error:
        executor.execute(data, "pass", 12)
    assert error.value.status_code == 503 and "private image" not in error.value.detail
    assert list(tmp_path.iterdir()) == [data]


def test_preflight_does_not_start_an_unwanted_job(tmp_path):
    """Reject invalid budgets, early cancellation and links before talking to Docker."""
    data = _snapshot(tmp_path)
    cancel = threading.Event()
    cancel.set()
    assert executor.execute(data, "pass", 1, cancel)["status"] == "cancelled"
    for timeout in (True, 0, 301):
        with pytest.raises(HTTPException):
            executor.execute(data, "pass", timeout)
    try:
        (data / "leak").symlink_to(tmp_path, target_is_directory=True)
    except OSError:
        pytest.skip("Directory links are unavailable")
    with pytest.raises(HTTPException) as error:
        executor.execute(data, "pass", 10)
    assert error.value.status_code == 422


@pytest.mark.parametrize(
    "bad",
    [
        b"",
        b"stdout\t!!\nstderr\t\n",
        _wire(stdout=b"x" * (sdk.MAX_TEXT + 1)),
        _wire(**{"../output.csv": b"bad"}),
        _wire(**{"a.svg": b"<svg />"}),
        _wire(**{"a.png": b"bad"}),
        _wire(**{"bad.json": b"{"}),
        _wire(**{"bad.txt": b"\xff"}),
        _wire(**{"a.txt": b"bad\x00text"}),
        _wire(**{"a.md": b"OK"}) + b"a.md\tQQ==\n",
        _wire(**{f"{i}.md": b"ok" for i in range(sdk.MAX_FILES + 1)}),
    ],
)
def test_invalid_channel_never_exposes_partial_files(tmp_path, bad):
    """The API must distrust content even when a script writes to the response channel."""
    channel = tmp_path / "response"
    channel.write_bytes(bad)
    result = executor._read_response(channel, 0)
    assert result["status"] == "failed" and not result["files"]


def test_output_limits_and_capture(tmp_path):
    """Bound both verbose tools and oversized artifacts."""
    channel = tmp_path / "response"
    channel.write_bytes(_wire(**{"a.txt": b"a" * (sdk.MAX_FILE_BYTES + 1)}))
    assert executor._read_response(channel, 0)["status"] == "failed"
    message = sdk._capture(io.BytesIO(("测" * 10000).encode())).decode()
    assert len(message) == sdk.MAX_TEXT and message.endswith("[output truncated]")


def test_supported_image_and_document_delivery(tmp_path):
    """Return verified PNG bytes and UTF-8 text together through the same channel."""
    image = io.BytesIO()
    Image.new("RGB", (10, 10), color="white").save(image, format="PNG")
    files = {"chart.png": image.getvalue(), "scores.json": b"[1, 2]", "report.md": "概览".encode()}
    channel = tmp_path / "response"
    channel.write_bytes(_wire(**files))
    assert executor._read_response(channel, 0)["files"] == files


@pytest.mark.skipif(not os.getenv("AUTODESIGN_ANALYSIS_TEST_IMAGE"), reason="Requires an offline Python Docker image")
def test_real_analysis_job(tmp_path, monkeypatch):
    """Exercise actual container permissions, code, error paths, cancellation and cleanup."""
    monkeypatch.setenv("AUTODESIGN_ANALYSIS_IMAGE", os.environ["AUTODESIGN_ANALYSIS_TEST_IMAGE"])
    script = """
import json, os, pathlib
from llm4ad_analysis import Experiment
assert os.getuid() == 65534 and set(os.listdir('/sys/class/net')) == {'lo'}
assert not any(k.startswith(('LLM4AD_', 'ANTHROPIC_', 'OPENAI_')) for k in os.environ)
assert not pathlib.Path('/var/run/docker.sock').exists()
exp = Experiment.current()
assert exp.latest_checkpoint()['generation'] == 9
assert Experiment.comparison().open('main.py', 'input').read() == 'value = 1\\n'
try:
    (exp.root / 'dataset.json').write_text('overwrite')
except OSError:
    pass
else:
    raise AssertionError('Snapshot is writable')
pathlib.Path('scores.json').write_text(json.dumps([row['score'] for row in exp.candidates()]))
print(len(exp.islands()))
"""
    with TemporaryDirectory(dir=os.getenv("AUTODESIGN_ANALYSIS_TEST_ROOT", str(tmp_path))) as directory:
        root = Path(directory)
        data = _snapshot(root)
        result = executor.execute(data, script, 15)
        assert result["status"] == "completed", result["stderr"]
        assert json.loads(result["files"]["scores.json"]) == [2, 4] and result["stdout"].strip() == "1"
        assert json.loads((data / "current/dataset.json").read_text())["generation"] == 9
        err = executor.execute(data, "raise ValueError('missing column')", 15)
        assert err["status"] == "failed" and "missing column" in err["stderr"]
        err = executor.execute(data, "import os; os.symlink('/etc/passwd', 'x.txt')", 15)
        assert err["status"] == "failed" and not err["files"]
        assert executor.execute(data, "import time; time.sleep(40)", 1)["status"] == "timed_out"
        stop = threading.Event()
        timer = threading.Timer(0.7, stop.set)
        timer.start()
        try:
            assert executor.execute(data, "import time; time.sleep(40)", 15, stop)["status"] == "cancelled"
        finally:
            timer.cancel()
        # Simulate a lost host supervisor while still observing the container's exit.
        monkeypatch.setattr(
            executor,
            "ContainerJobSpec",
            lambda **options: container_runtime.ContainerJobSpec(**options, enforce_timeout=False),
        )
        assert executor.execute(data, "import time; time.sleep(6)", 1)["status"] == "timed_out"
        assert list(root.iterdir()) == [data]
