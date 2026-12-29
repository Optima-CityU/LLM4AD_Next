"""End-to-end evolution ZIP round trips using SQLite and isolated local files."""

import asyncio
import json
import os
import subprocess
import sys
import time
import uuid
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from urllib.parse import unquote

import pytest
import yaml
from fastapi import BackgroundTasks, HTTPException
from sqlmodel import Session, SQLModel, create_engine, select
from sqlmodel.pool import StaticPool

from app import models
from app.core.config import settings
from app.schemas.evolution_archive import ExportSelection, ImportSelection
from app.services import evolution_archive_export as export
from app.services import evolution_archive_history as history
from app.services import evolution_archive_transfers as transfers
from app.services.autodesign_analysis import project_scripts
from app.services.evolution_archive_read import inspect_package

SAMPLE = Path(__file__).resolve().parents[4] / "skills/llm4ad-cloud-package/assets/knapsack"


class Objects:
    """Track independent object prefixes and allow a post-write storage failure."""

    def __init__(self):
        self.files = {}
        self.fail_at = None

    def list_objects(self, prefix):
        return [key for key in self.files if key.startswith(prefix)]

    def iter_download(self, key):
        yield self.files[key]

    def download(self, key):
        return self.files[key]

    def ensure_bucket(self):
        pass

    def copy_objects(self, src_prefix, dst_prefix):
        for key in self.list_objects(src_prefix + "/"):
            self.files[dst_prefix + key[len(src_prefix) :]] = self.files[key]

    def get_prefix_total_size(self, prefix):
        return sum(len(self.files[key]) for key in self.list_objects(prefix))

    def upload(self, key, data, **kwargs):
        self.files[key] = data.read() if hasattr(data, "read") else data
        if self.fail_at == len(self.files):
            raise OSError("simulated storage outage")

    def delete_many(self, keys):
        for key in keys:
            self.files.pop(key, None)


@pytest.fixture
def env(tmp_path, monkeypatch):
    """Create a branched family, another task and a foreign account."""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    tables = [
        models.User,
        models.Project,
        models.Task,
        models.TaskLog,
        models.UserMemoryConfig,
        models.ProjectMemoryConfig,
        models.LLMProvider,
        models.EmbeddingProvider,
        models.EvolutionImportReceipt,
        models.UserDefaultModel,
        models.PaperWorkspace,
        models.PaperSourceVersion,
        models.AutoDesignSession,
    ]
    SQLModel.metadata.create_all(engine, tables=[model.__table__ for model in tables])
    store = Objects()
    monkeypatch.setattr(export, "storage", store)
    for field in ("HOST_PROJECT_HOME", "DOCKER_PROJECT_HOME"):
        monkeypatch.setattr(settings, field, str(tmp_path))
    with Session(engine) as db:
        user, foreign = [models.User(email=f"{i}@example.org", hashed_password="unused") for i in range(2)]
        project = models.Project(name="背包实验", description="Alternative seeds", icon="Box", user_id=user.id)
        other = models.Project(name="Destination", user_id=foreign.id)
        db.add_all([user, foreign, project, other])
        versions = []
        for i, parent in enumerate([None, 0, 0, 1, None]):
            config = yaml.safe_load((SAMPLE / "config.yaml").read_text())
            config["random_seed"] = i + 100
            task = models.Task(
                name=f"Run {i}",
                tag=f"tag {i}",
                input_args=config,
                project_id=project.id,
                created_time=datetime(2026, 1, 1, tzinfo=UTC) + timedelta(days=i),
                group_id=None if parent is None else versions[0].id,
                parent_id=None if parent is None else versions[parent].id,
            )
            task.input_data_path = f"tasks/{task.id}/saved"
            prefix = f"{task.input_data_path}/knapsack/"
            for file in SAMPLE.rglob("*"):
                if file.is_file() and "__pycache__" not in file.parts and file.name != "config.yaml":
                    store.files[prefix + file.relative_to(SAMPLE).as_posix()] = file.read_bytes()
            store.files[prefix + "table.bin"] = b"x" * (300 * 1024)
            store.files[prefix + "version.txt"] = f"only {i}".encode()
            store.files[prefix + ".env"] = b"CREDENTIALS_SHOULD_NOT_ESCAPE"
            versions.append(task)
        versions[0].active_child_id = versions[1].id
        db.add_all(versions)
        db.commit()
        yield SimpleNamespace(
            db=db,
            engine=engine,
            user=user,
            foreign=foreign,
            project=project,
            other=other,
            versions=versions,
            store=store,
            tmp=tmp_path,
            monkeypatch=monkeypatch,
        )
    engine.dispose()


def selection(env, scope="family", index=3, **fields):
    """Build an export request using the version shown in the UI."""
    task_id = env.versions[index].id if scope != "project" else None
    preview = export.get_options(env.db, env.user, env.project.id, task_id)
    return ExportSelection(project_id=env.project.id, scope=scope, task_id=task_id, revision=preview.revision, **fields)


def pack(env, request):
    """Run the same packer used by background transfers."""
    path = env.tmp / f"{uuid.uuid4()}.zip"
    progress = []
    filename, _ = export.build_archive(env.db, env.user, request, path, progress=progress.append, check=lambda: None)
    assert filename.endswith(".zip") and str(env.project.id) not in filename
    assert progress == sorted(progress) and progress[-1] > 90
    return path


def inspected(env, path, transfer_id=None):
    """Inspect as a different logged-in account and leave the fixture intact."""
    directory = env.tmp / uuid.uuid4().hex
    directory.mkdir()
    return inspect_package(env.db, env.foreign, path, directory, transfer_id or uuid.uuid4(), "zh")


@pytest.mark.parametrize(
    ("scope", "expected"), [("single", [3]), ("family", [0, 1, 2, 3]), ("project", list(range(5)))]
)
def test_real_archive_scope_and_preview(env, scope, expected):
    path = pack(env, selection(env, scope))
    with zipfile.ZipFile(path) as archive:
        assert sum(name.endswith("/table.bin") for name in archive.namelist()) == 1
        raw = b"".join(archive.read(name) for name in archive.namelist())
        for key in [str(env.versions[0].id), str(env.project.id), str(env.user.id), "CREDENTIALS_SHOULD_NOT_ESCAPE"]:
            assert key.encode() not in raw
        assert "config.yaml" in str(archive.namelist())
        assert json.loads(archive.read("manifest.json"))["format_version"] == 1
    docs = inspected(env, path)
    assert [v.config["random_seed"] for v in docs.inputs] == [100 + i for i in expected]
    assert [v.version.name for v in docs.inputs] == [f"Run {i}" for i in expected]
    for item, number in zip(docs.inputs, expected, strict=True):
        assert (item.source / "table.bin").stat().st_size == 300 * 1024
        assert (item.source / "version.txt").read_text() == f"only {number}"
    assert docs.inputs[0].version.parent is None
    assert docs.preview.name == env.project.name
    assert docs.preview.versions[0 if scope == "single" else 1].active
    assert len(env.db.exec(select(models.Project)).all()) == 2


def test_export_read_is_passive_and_rechecks_source_revision(env):
    root = env.versions[0]
    root.active_child_id = None
    env.db.add(root)
    env.db.commit()
    request = selection(env)
    assert root.active_child_id is None
    env.versions[2].tag = "concurrent edit"
    env.db.add(env.versions[2])
    env.db.commit()
    with pytest.raises(HTTPException, match="stale"):
        pack(env, request)
    with pytest.raises(HTTPException) as err:
        export.get_options(env.db, env.foreign, env.project.id, root.id)
    assert err.value.status_code == 403
    assert not any(env.tmp.glob("*.zip"))


def test_legacy_preview_no_execution(env):
    path = env.tmp / "legacy.zip"
    with zipfile.ZipFile(path, "w") as archive:
        for file in SAMPLE.rglob("*"):
            if file.is_file() and "__pycache__" not in file.parts:
                data = (
                    file.read_bytes()
                    if file.name != "knapsack_evaluator.py"
                    else b"raise RuntimeError('never execute')"
                )
                archive.writestr("example/" + file.relative_to(SAMPLE).as_posix(), data)
    docs = inspected(env, path)
    assert docs.preview.format == "legacy" and len(docs.inputs) == 1
    assert docs.preview.name == "knapsack-cloud"
    assert not env.db.new


def commit(env, docs, selection=None):
    """Publish isolated archive inputs with an idempotent receipt."""
    from app.services import evolution_archive_import as service

    env.monkeypatch.setattr(service, "storage", env.store)
    with TemporaryDirectory(dir=env.tmp) as temp:
        return service.commit_import(
            env.db,
            env.foreign,
            docs.preview.transfer_id,
            selection or ImportSelection(),
            docs,
            Path(temp),
        )


def test_import_all_rebuilds_the_families_and_receipts(env):
    docs = inspected(env, pack(env, selection(env, "project")))
    overrides = ImportSelection(name="实验副本", icon="Box", description="readable")
    result = commit(env, docs, overrides)
    assert result.versions == 5 and result.families == 2
    project = env.db.get(models.Project, result.project_id)
    assert (project.name, project.user_id, project.description) == ("实验副本", env.foreign.id, "readable")
    tasks = models.Task
    restored = env.db.exec(select(tasks).where(tasks.project_id == project.id).order_by(tasks.created_time)).all()
    assert len(restored) == 5
    assert result.task_id == restored[0].active_child_id == restored[1].id
    assert [v.parent_id for v in restored] == [None, restored[0].id, restored[0].id, restored[1].id, None]
    assert [v.group_id for v in restored] == [None, restored[0].id, restored[0].id, restored[0].id, None]
    assert not {v.id for v in restored} & {v.id for v in env.versions}
    assert len({v.input_data_path for v in restored}) == 5
    for i, task in enumerate(restored):
        assert task.status == "uninitialized" and not task.celery_task_id
        assert task.archive_origin["number"] == (0 if i == 4 else i)
        assert env.store.files[f"{task.input_data_path}/knapsack/version.txt"] == f"only {i}".encode()
        assert task.input_args["random_seed"] == 100 + i
        assert task.tag == f"tag {i}"
    assert commit(env, docs, overrides) == result
    with pytest.raises(HTTPException, match="stale"):
        commit(env, docs, ImportSelection(name="Different"))
    assert len(env.db.exec(select(models.Project)).all()) == 3


@pytest.mark.parametrize("results", [True, False])
def test_analysis_packages_follow_selected_versions_but_never_become_inputs(env, results):
    """Source, local SDK and optional measured data survive a native archive round trip."""
    task = env.versions[3]
    task.status = models.TaskStatus.COMPLETED
    env.db.add(task)
    env.db.commit()
    root = env.tmp / f"code_user-{env.user.id}" / str(task.id)
    snapshot = env.tmp / "private" / "current"
    snapshot.mkdir(parents=True)
    dataset = {
        "task_id": str(task.id),
        "config": {"private": "never-export"},
        "logs": ["never-export"],
        "candidates": [{"id": "a", "score": 5, "evidence": {"path": "never-export"}}],
        "history": [{"generation": 3, "avg_score": 5}],
        "population": {"counts": [2, 3]},
    }
    (snapshot / "dataset.json").write_text(json.dumps(dataset))
    source = """from llm4ad_analysis import Experiment
e = Experiment.current()
print(e.candidates()[0]["score"], e.history()[0]["generation"], sum(e.population()["counts"]))
"""
    earlier = selection(env, "single")
    relative = project_scripts.publish(root, snapshot, source)
    with pytest.raises(HTTPException, match="stale"):
        pack(env, earlier)
    (root / "script" / "manual.py").write_text("never-export")
    (root / relative).with_name("credentials.txt").write_text("never-export")
    with zipfile.ZipFile(pack(env, selection(env, "single", index=0))) as archive:
        assert not any("/script/" in name for name in archive.namelist())
    path = pack(env, selection(env, "single", results=results, history=False))
    with zipfile.ZipFile(path) as archive:
        names = [key for key in archive.namelist() if "/script/" in key]
        assert all(key.startswith("versions/v3/script/analysis-") for key in names)
        assert len(names) == (4 if results else 3)
        assert any(name.endswith("/measurements.json") for name in names) == results
        raw = b"".join(archive.read(name) for name in names)
        assert b"never-export" not in raw and str(task.id).encode() not in raw
    docs = inspected(env, path)
    assert docs.inputs[0].scripts and not (docs.inputs[0].source / "script").exists()
    result = commit(env, docs)
    restored = env.db.get(models.Task, result.task_id)
    new_root = env.tmp / f"code_user-{env.foreign.id}" / str(restored.id)
    (script,) = new_root.glob("script/analysis-*/analysis.py")
    assert script.read_text() == source and not restored.archive_origin["has_evidence"]
    assert not any("/script/" in key for key in env.store.list_objects(restored.input_data_path))
    if results:
        assert subprocess.check_output([sys.executable, "-B", "analysis.py"], cwd=script.parent).strip() == b"5 3 5"
    else:
        assert not script.with_name("measurements.json").exists()


def test_selected_child_alone_is_a_root_in_existing_project(env):
    docs = inspected(env, pack(env, selection(env)))
    result = commit(
        env,
        docs,
        ImportSelection(
            version="v3",
            project_id=env.other.id,
            name="Selected",
            enable_memory=False,
        ),
    )
    task = env.db.get(models.Task, result.task_id)
    assert result.versions == result.families == 1
    assert task.name == "Selected" and task.archive_origin["number"] == 3
    assert env.other.name == "Destination" and task.project_id == env.other.id
    assert task.group_id is None and task.parent_id is None and task.active_child_id == task.id
    assert task.input_args["memory"]["enabled"] is False
    assert len(env.db.exec(select(models.Task)).all()) == 6


def test_running_imported_as_editable_and_never_joined(env):
    version = env.versions[3]
    version.status = models.TaskStatus.RUNNING
    version.celery_task_id = "never-link"
    env.db.add(version)
    env.db.commit()
    docs = inspected(env, pack(env, selection(env, "single")))
    assert "running" in docs.inputs[0].version.warnings
    result = commit(env, docs)
    task = env.db.get(models.Task, result.task_id)
    assert task.status == "uninitialized" and not task.celery_task_id
    assert task.archive_origin["status"] == "running" and not task.archive_origin["has_evidence"]


def test_failure_rolls_back_all_sql_and_every_uploaded_object(env):
    docs = inspected(env, pack(env, selection(env)))
    original = env.store.files.copy()
    env.store.fail_at = len(original) + len(original) // 3
    with pytest.raises(OSError):
        commit(env, docs)
    assert env.store.files == original
    for model, count in [
        (models.UserMemoryConfig, 0),
        (models.ProjectMemoryConfig, 0),
        (models.Project, 2),
        (models.Task, 5),
        (models.EvolutionImportReceipt, 0),
    ]:
        assert len(env.db.exec(select(model)).all()) == count
    env.store.fail_at = None
    assert commit(env, docs).versions == 4


def test_completed_history_preserved_and_readable_from_stats(env):
    from app.services.task_service.auth import require_unstarted_task
    from app.services.task_service.stats import get_task_stats

    version = env.versions[3]
    version.status = models.TaskStatus.COMPLETED
    version.reports = {"summary": {"title": "Observed margins", "content": "Saved result"}}
    version.celery_task_id = "local-only"
    env.db.add(version)
    env.db.add(
        models.TaskLog(
            task_id=version.id,
            type="generated",
            timestamp=datetime.now(UTC),
            data={"id": "c1", "generation": 2, "evaluation": {"score": 42.5, "success": True}},
        )
    )
    env.db.commit()
    run = env.tmp / f"code_user-{env.user.id}" / str(version.id) / "llm4ad/run"
    (run / "best/code").mkdir(parents=True)
    (run / "best/code/solve.py").write_text("print('best')")
    (run / "best/metadata.json").write_text('{"id":"c1","evaluation":{"score":42.5}}')
    docs = inspected(env, pack(env, selection(env, "single")))
    result = commit(env, docs)
    restored = env.db.get(models.Task, result.task_id)
    assert restored.status == "completed" and restored.archive_origin["has_evidence"]
    assert restored.celery_task_id is None and restored.reports["summary"]["title"] == "Observed margins"
    with pytest.raises(HTTPException):
        require_unstarted_task(restored)
    stats = get_task_stats(env.db, restored.id, env.foreign)
    assert stats.solution_count == 1 and stats.max_score == 42.5
    dest = env.tmp / f"code_user-{env.foreign.id}" / str(restored.id)
    assert (dest / "llm4ad/run/best/code/solve.py").read_text() == "print('best')"
    assert (dest / "version.txt").read_text() == "only 3"


def test_new_file_types_survive_real_zip_without_registering_a_language(env):
    """Transfer arbitrary user-defined source names through preview and independent restoration."""
    version = env.versions[3]
    version.status = models.TaskStatus.COMPLETED
    env.db.add(version)
    env.db.commit()
    run = env.tmp / f"code_user-{env.user.id}" / str(version.id) / "llm4ad/run"
    (run / "generated").mkdir(parents=True)
    (run / "best/code/src").mkdir(parents=True)
    data = {
        "src/优化器.myLangV9": "// 演化结果\nsolve x -> x + 1\n",
        "src/model.fragment.extra": "return 2.0\r\n",
        "src/Formula": "scale = 2\n",
        "src/table.json": '{"params":[1,2,3]}',
        "src/worker.ts": "export const score = (x: number) => x * 2",
    }
    for name, content in data.items():
        (run / "best/code" / name).write_bytes(content.encode())
        env.store.files[f"{version.input_data_path}/knapsack/{name}"] = content.encode()
    node = {
        "id": "fresh",
        "generation": 5,
        "evaluation": {"score": -1.25},
        "code_artifacts": [
            {"file_path": name, "content": content, "content_mode": "full"} for name, content in data.items()
        ],
    }
    (run / "generated/fresh.json").write_text(json.dumps(node))
    docs = inspected(env, pack(env, selection(env, "single")))
    assert all(warn not in docs.preview.versions[0].warnings for warn in ("partial_results", "partial_history"))
    result = commit(env, docs)
    target = env.tmp / f"code_user-{env.foreign.id}" / str(result.task_id)
    restored = target / "llm4ad/run"
    for name, content in data.items():
        assert (target / name).read_bytes() == content.encode()
        assert (restored / "best/code" / name).read_bytes() == content.encode()
    assert json.loads((restored / "generated/fresh.json").read_bytes()) == node
    from app.services.task_service import get_task_stats

    assert get_task_stats(env.db, result.task_id, env.foreign).max_score == -1.25


def _shader_run(env, version):
    """Save paired SQL events and files like a real run with migrated and unevaluated nodes."""
    from app.utils.log_persist import strip_generated_code_content

    version.status = models.TaskStatus.COMPLETED
    run = env.tmp / f"code_user-{env.user.id}" / str(version.id) / "llm4ad/run"
    (run / "generated").mkdir(parents=True)
    (run / "best/code").mkdir(parents=True)
    start = datetime(2026, 1, 2, tzinfo=UTC)
    for i in range(181):
        key = f"node{i}"
        parent = f"node{i-1}"
        generation = 0 if i < 6 else 1 if i < 19 else 2 + (i - 19) // 9
        if i and i % 20 == 0:
            alias = f"migrant{i}"
            migration = {"migrants": [{"source_id": parent, "id": alias}], "generation": generation}
            env.db.add(
                models.TaskLog(
                    task_id=version.id, type="migration", timestamp=start + timedelta(seconds=2 * i - 1), data=migration
                )
            )
            parent = alias
        source = f"// See https://example.invalid/notes\nvoid main() {{ float x = {i}.0; }}\n"
        node = {
            "id": key,
            "generation": generation,
            "island_id": i % 3,
            "parent_ids": [] if i < 11 else [parent],
            "evaluation": {"score": i / 7, "metrics": {"speed": i / 7}} if i < 172 else None,
            "code_artifacts": (
                [{"file_path": "render.glsl", "content": source, "content_mode": "full", "language": "glsl"}]
                if i >= 3
                else []
            ),
        }
        name = f"island_{i%3}_gen_{generation}_{key}.json"
        (run / "generated" / name).write_text(json.dumps(node))
        if i == 171:
            (run / "best/code/render.glsl").write_text(source)
            (run / "best/metadata.json").write_text(json.dumps({"id": key, "evaluation": node["evaluation"]}))
        strip_generated_code_content({"type": "generated", "data": node})
        env.db.add(
            models.TaskLog(
                task_id=version.id,
                type="generated",
                timestamp=start + timedelta(seconds=2 * i),
                data={"file_name": name, "data": node},
            )
        )
    env.db.add(version)
    env.db.commit()


def test_round_trip_keeps_every_graph_node_parent_migrant_and_score(env):
    """Compare the actual graph APIs across a ZIP transfer, including code-less SQL and shader snapshots."""
    from app.services.task_service.logs import get_task_logs
    from app.services.task_service.stats import get_task_stats

    original = env.versions[3]
    _shader_run(env, original)

    def graph(version, user):
        rows = get_task_logs(env.db, version, user, limit=0, log_type=["generated", "migration"]).entries
        return [
            (
                (
                    entry["file_name"],
                    entry["data"]["id"],
                    entry["data"].get("parent_ids"),
                    entry["data"].get("island_id"),
                    entry["data"].get("generation"),
                    entry["data"]["evaluation"],
                )
                if entry["type"] == "generated"
                else (entry["generation"], entry["migrants"])
            )
            for entry in rows
        ]

    expected = graph(original.id, env.user)
    assert len(expected) == 181 + 9
    docs = inspected(env, pack(env, selection(env, "single", logs=True)))
    result = commit(env, docs)
    restored = graph(result.task_id, env.foreign)
    assert len(restored) == len(expected)
    assert restored == expected
    assert get_task_stats(env.db, result.task_id, env.foreign).solution_count == 181
    run = env.tmp / f"code_user-{env.foreign.id}" / str(result.task_id) / "llm4ad/run"
    assert len(list((run / "generated").glob("*.json"))) == 181
    shader = (run / "best/code/render.glsl").read_text()
    assert "void main()" in shader and "example.invalid" not in shader
    saved = json.loads((run / "generated/island_0_gen_18_node171.json").read_text())
    assert saved["code_artifacts"][0]["content"] == shader


@pytest.fixture
def api(env):
    """Run the actual HTTP endpoints with fresh per-request database sessions."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api import deps
    from app.api.llm4ad.evolution_archives import router
    from app.services import evolution_archive_import as service

    env.monkeypatch.setattr(service, "storage", env.store)
    app = FastAPI()
    app.include_router(router)

    def get_db():
        with Session(env.engine) as db:
            yield db

    current = SimpleNamespace(id=env.user.id)

    def get_user(session: deps.SessionDep):
        return session.get(models.User, current.id)

    app.dependency_overrides[deps.get_db] = get_db
    app.dependency_overrides[deps.get_current_user] = get_user
    with TestClient(app, base_url="http://testserver/evolution-archives/") as client:
        yield client, current


def test_http_full_export_inspection_single_import_and_receipt(api, env):
    client, current = api
    project = str(env.project.id)
    options = client.get("options", params={"project_id": project})
    assert options.status_code == 200 and len(options.json()["versions"]) == 5
    spec = {"scope": "project", "project_id": project, "revision": options.json()["revision"]}
    job = client.post("exports", json=spec)
    assert job.status_code == 202 and job.json()["phase"] == "packing"
    key = job.json()["transfer_id"]
    url = f"exports/{key}"
    ready = client.get(url)
    assert ready.status_code == 200 and ready.json()["progress"] == 100, ready.text
    assert ready.json()["phase"] == "ready"
    current.id = env.foreign.id
    assert client.get(url).status_code == 404
    assert client.get(f"{url}/download").status_code == 404
    assert client.post("exports", json=spec).status_code == 403
    assert client.get("options", params={"project_id": project}).status_code == 403
    assert client.delete(f"transfers/{key}").status_code == 204
    current.id = env.user.id
    download = client.get(f"{url}/download")
    assert download.headers["content-type"] == "application/zip"
    assert "attachment;" in download.headers["content-disposition"]
    assert "LLM4AD-背包实验-project-" in unquote(download.headers["content-disposition"])
    data = download.content
    assert len(data) == ready.json()["size"]
    assert client.delete(f"transfers/{key}").status_code == 204
    assert client.get(url).status_code == 404
    current.id = env.foreign.id
    start = client.post("uploads", json={"size": len(data)})
    assert start.status_code == 201
    assert start.json()["offset"] == 0 and start.json()["chunk_size"] == 8 * 1024 * 1024
    upload = start.json()["transfer_id"]
    route = f"uploads/{upload}"
    headers = {"Content-Type": "application/octet-stream"}

    def send(offset, chunk):
        return client.put(route, params={"offset": offset}, content=chunk, headers=headers)

    assert send(3, b"abc").status_code == 409
    assert send(0, data[:31]).json()["offset"] == 31
    assert send(0, data[:31]).json()["offset"] == 31
    assert send(0, b"conflicting").status_code == 409
    assert client.post(f"{route}/inspect").status_code == 409
    assert send(31, data[31:]).json()["offset"] == len(data)
    commit_url = f"{route}/import"
    body = {"version": "t0-v3", "name": "恢复第 3 版", "language": "zh"}
    assert client.post(commit_url, json=body).status_code == 409
    current.id = env.user.id
    assert send(0, data[:31]).status_code == 404
    assert client.post(f"{route}/inspect").status_code == 404
    current.id = env.foreign.id
    preview = client.post(f"{route}/inspect?language=zh")
    assert preview.status_code == 200, preview.text
    assert preview.json()["transfer_id"] == upload
    assert len(env.db.exec(select(models.Project)).all()) == 2
    assert len(env.db.exec(select(models.Task)).all()) == 5
    assert client.post(commit_url, json={**body, "version": "foreign"}).status_code == 409
    assert client.post(commit_url, json={**body, "project_id": project}).status_code == 403
    imported = client.post(commit_url, json=body)
    assert imported.status_code == 200 and imported.json()["versions"] == 1, imported.text
    assert client.post(commit_url, json=body).json() == imported.json()
    assert client.post(commit_url, json={**body, "name": "other"}).status_code == 409
    assert client.post(f"{route}/inspect").status_code == 404
    current.id = env.user.id
    assert client.post(commit_url, json=body).status_code == 404
    restored = env.db.get(models.Task, uuid.UUID(imported.json()["task_id"]))
    assert restored.archive_origin["number"] == 3
    assert restored.input_args["random_seed"] == 103 and restored.parent_id is None
    assert len(env.db.exec(select(models.Project)).all()) == 3
    assert len(env.db.exec(select(models.Task)).all()) == 6
    assert not any(env.tmp.rglob("project.zip"))


def test_http_declared_size_mime_chunk_bound_and_expiry(api, env):
    client, current = api
    env.monkeypatch.setattr(settings, "EVOLUTION_ARCHIVE_MAX_MB", 1)
    assert client.post("uploads", json={"size": 1024**2 + 1}).status_code == 413
    assert client.post("uploads", json={"size": 0}).status_code == 422
    env.monkeypatch.setattr(transfers, "CHUNK_SIZE", 16)
    key = client.post("uploads", json={"size": 64}).json()["transfer_id"]
    route = f"uploads/{key}"
    assert client.put(route, params={"offset": 0}, content=b"a").status_code == 415
    headers = {"content-type": "application/octet-stream"}
    assert client.put(route, params={"offset": 0}, content=b"x" * 17, headers=headers).status_code == 413
    assert client.put(route, params={"offset": 0}, content=b"x" * 16, headers=headers).status_code == 200
    folder = env.tmp / ".evolution-archives" / str(current.id) / key
    os.utime(folder / "state.json", (0, 0))
    assert client.post(f"{route}/inspect").status_code == 404
    transfers.cleanup_expired()
    assert not folder.exists()


def test_http_revalidates_bytes_at_commit(api, env):
    client, current = api
    data = pack(env, selection(env, "single")).read_bytes()
    key = client.post("uploads", json={"size": len(data)}).json()["transfer_id"]
    route = f"uploads/{key}"
    transfers.append_chunk(current.id, uuid.UUID(key), 0, data)
    assert client.post(f"{route}/inspect").is_success
    path = env.tmp / ".evolution-archives" / str(current.id) / key / "project.zip"
    path.write_bytes(data[:-1] + b"x")
    failed = client.post(f"{route}/import", json={})
    assert failed.status_code == 409 and failed.json()["detail"] == "stale"
    assert len(env.db.exec(select(models.Project)).all()) == 2
    assert client.delete(f"transfers/{key}").status_code == 204
    assert not path.exists()


def test_transfer_capacity_and_cancel_before_packing(env):
    queue = BackgroundTasks()
    pending = transfers.start_export(env.db, env.user, selection(env), queue)
    for _ in range(2):
        transfers.reserve_upload(env.user.id, 100)
    with pytest.raises(HTTPException, match="busy"):
        transfers.reserve_upload(env.user.id, 100)
    transfers.discard(env.user.id, pending.transfer_id)
    asyncio.run(queue())
    with pytest.raises(HTTPException, match="expired"):
        transfers.export_status(env.user.id, pending.transfer_id)
    assert not any(env.tmp.rglob("*.zip"))
    assert transfers.reserve_upload(env.user.id, 100).offset == 0


def test_cancel_while_packing_releases_partial_archive(env):
    queue = BackgroundTasks()
    pending = transfers.start_export(env.db, env.user, selection(env), queue)

    def interrupt(_db, user, _spec, target, *, progress, check):
        target.write_bytes(b"partial")
        progress(30)
        assert transfers.export_status(user.id, pending.transfer_id).progress == 30
        transfers.discard(user.id, pending.transfer_id)
        check()
        pytest.fail("The cancelled packer should stop")

    env.monkeypatch.setattr(transfers, "build_archive", interrupt)
    asyncio.run(queue())
    with pytest.raises(HTTPException, match="expired"):
        transfers.export_status(env.user.id, pending.transfer_id)
    assert not any(env.tmp.rglob("*.zip"))


def test_single_version_reports_intermediate_progress_during_history(env):
    """Each optional phase is observable while the original packer owns the lock."""
    version = env.versions[3]
    version.status = models.TaskStatus.COMPLETED
    env.db.commit()
    queue = BackgroundTasks()
    job = transfers.start_export(env.db, env.user, selection(env, "single", logs=True), queue)
    owner = env.user.id
    assert transfers.export_status(owner, job.transfer_id).progress == 0
    seen = {}
    capture = history._capture_group

    def observe(db, task, reader):
        status = transfers.export_status(owner, job.transfer_id)
        assert status.phase == "packing"
        seen[reader.group] = status.progress
        yield from capture(db, task, reader)

    env.monkeypatch.setattr(history, "_capture_group", observe)
    asyncio.run(queue())
    assert transfers.export_status(owner, job.transfer_id).phase == "ready"
    assert set(seen) == {"results", "history", "logs", "git"}
    assert 0 < seen["results"] < seen["history"] < seen["logs"] < seen["git"] < 100


def test_cancel_is_observed_before_the_next_history_artifact(env):
    """Do not keep traversing the workspace after a cancellation."""
    env.versions[3].status = models.TaskStatus.COMPLETED
    env.db.commit()
    queue = BackgroundTasks()
    job = transfers.start_export(env.db, env.user, selection(env, "single"), queue)
    owner = env.user.id
    touched = []

    def capture(_db, _task, reader):
        touched.append(reader.group)
        transfers.discard(owner, job.transfer_id)
        yield "results/best/summary.txt", b"checkpoint"
        touched.append("continued")

    env.monkeypatch.setattr(history, "_capture_group", capture)
    asyncio.run(queue())
    assert touched == ["results"]
    assert not (transfers._root() / str(owner) / str(job.transfer_id)).exists()


def test_worker_exit_ends_polling_and_drops_unfinished_archive(env):
    """A worker crash must not leave the browser waiting until transfer expiry."""

    class ExitWorker(BaseException):
        pass

    owner = env.user.id
    choice = selection(env)
    job = transfers.start_export(env.db, env.user, choice, BackgroundTasks())
    path = transfers._path(owner, job.transfer_id)
    observed = []

    def stop(_db, _user, _selection, output, **_kwargs):
        observed.append(transfers.export_status(owner, job.transfer_id).progress)
        output.write_bytes(b"partial")
        (output.parent / "incomplete").mkdir()
        raise ExitWorker

    env.monkeypatch.setattr(transfers, "build_archive", stop)
    with pytest.raises(ExitWorker):
        transfers._pack(env.engine, owner, job.transfer_id, choice)
    state = transfers.export_status(owner, job.transfer_id)
    assert state.phase == "failed" and state.detail == "interrupted"
    assert observed[0] > 0
    assert transfers.export_status(owner, job.transfer_id) == state
    assert not (path / "project.zip").exists() and not (path / "incomplete").exists()


def test_late_worker_cannot_revive_abandoned_job(env):
    """Allow normal dispatch latency but close an unclaimed reservation."""
    queue = BackgroundTasks()
    owner = env.user.id
    job = transfers.start_export(env.db, env.user, selection(env), queue)
    path = transfers._path(owner, job.transfer_id)
    assert transfers.export_status(owner, job.transfer_id).phase == "packing"
    stamp = time.time() - 120
    os.utime(path / "state.json", (stamp, stamp))
    status = transfers.export_status(owner, job.transfer_id)
    assert status.phase == "failed" and status.detail == "interrupted"
    asyncio.run(queue())
    assert transfers.export_status(owner, job.transfer_id) == status
    assert not (path / "project.zip").exists()


@pytest.mark.parametrize("detail", ["missing_input", "invalid_history"])
def test_export_identifies_unavailable_inputs_and_history_separately(env, detail):
    """Give actionable failures without exposing internal configuration or paths."""
    version = env.versions[3]
    version.status = models.TaskStatus.COMPLETED
    if detail == "missing_input":
        evaluator = {**version.input_args["evaluator"], "dataset": {"mode": "files", "files": ["absent.csv"]}}
        version.input_args = {**version.input_args, "evaluator": evaluator}
    else:

        def invalid(*_args, **_kwargs):
            raise ValueError("private workspace path")

        env.monkeypatch.setattr(history, "capture_history", invalid)
    env.db.commit()
    queue = BackgroundTasks()
    job = transfers.start_export(env.db, env.user, selection(env, "single"), queue)
    asyncio.run(queue())
    status = transfers.export_status(env.user.id, job.transfer_id)
    assert status.phase == "failed" and status.detail == detail
    assert not any(env.tmp.rglob("*.zip"))


def test_export_failure_hides_internal_error_and_discards_zip(env):
    queue = BackgroundTasks()
    pending = transfers.start_export(env.db, env.user, selection(env), queue)

    def fail(*args, **_kwargs):
        args[3].write_bytes(b"partial")
        raise OSError("credential details not safe for client")

    env.monkeypatch.setattr(transfers, "build_archive", fail)
    asyncio.run(queue())
    state = transfers.export_status(env.user.id, pending.transfer_id)
    assert state.phase == "failed" and state.detail == "unavailable"
    assert not any(env.tmp.rglob("*.zip"))


def test_branch_from_imported_results_uses_input_or_best_and_never_reuses_scores(env):
    from app.core import storage
    from app.services import autodesign_service as service
    from app.services import paper_service
    from app.services.task_service import crud

    for module in (storage, service, crud):
        env.monkeypatch.setattr(module, "storage", env.store)
    env.monkeypatch.setattr(paper_service, "_storage", lambda: env.store)
    task = env.versions[3]
    task.status = models.TaskStatus.COMPLETED
    env.db.add(task)
    env.db.add(
        models.TaskLog(
            task_id=task.id,
            type="generated",
            timestamp=datetime.now(UTC),
            data={"id": "c1", "generation": 3, "evaluation": {"success": True, "score": 13.0}},
        )
    )
    env.db.commit()
    best = env.tmp / f"code_user-{env.user.id}" / str(task.id) / "llm4ad/run/best/code"
    best.mkdir(parents=True)
    (best / "solver.py").write_text("def solve(data): return 'best'")
    parent_id = commit(env, inspected(env, pack(env, selection(env, "single")))).task_id
    db, user = env.db, env.foreign
    parent = db.get(models.Task, parent_id)
    assert parent.status == "completed"
    assert crud.get_task_tree(db, parent_id, user).root.archive_origin.has_evidence
    manual = crud.copy_task(db, parent_id, user, is_child=True)
    original = service._input_entries(parent)
    assert service._input_entries(manual) == original and not manual.archive_origin
    assert manual.input_args == parent.input_args and manual.input_data_path != parent.input_data_path
    session = service.resolve_task_session(db, user, parent_id)
    result = service.create_child(db, user, session.id, parent_id=parent_id, seed="best")
    child = db.get(models.Task, uuid.UUID(result["task_id"]))
    files = service._input_entries(child)
    assert files["algorithm/solver.py"] == (best / "solver.py").read_bytes()
    assert files["knapsack_evaluator.py"] == original["knapsack_evaluator.py"]
    assert files["table.bin"] == original["table.bin"]
    assert service._input_entries(parent) == original
    tree = crud.get_task_tree(db, parent_id, user)
    assert {manual.id, child.id} == {item.id for item in tree.children}
    for branch in (child, manual):
        assert not branch.archive_origin and not branch.reports and not branch.celery_task_id
        assert branch.status == "uninitialized" and branch.parent_id == branch.group_id == parent.id
        assert not db.exec(select(models.TaskLog).where(models.TaskLog.task_id == branch.id)).all()
    assert len(db.exec(select(models.TaskLog).where(models.TaskLog.task_id == parent.id)).all()) == 1


def test_archive_migration_preserves_preexisting_task_and_cascades_receipt():
    from importlib import import_module

    import sqlalchemy as sa
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from alembic.script import ScriptDirectory

    migration = import_module("app.alembic.versions.e77bc4dd6102_evolution_project_archives")
    scripts = ScriptDirectory(str(Path(migration.__file__).parents[1]))
    assert scripts.get_current_head() and scripts.get_revision(migration.revision)
    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        connection.execute(sa.text("PRAGMA foreign_keys=ON"))
        connection.execute(sa.text("CREATE TABLE user(id CHAR(32) PRIMARY KEY)"))
        connection.execute(sa.text("CREATE TABLE task(id CHAR(32) PRIMARY KEY)"))
        connection.execute(sa.text("INSERT INTO user VALUES ('owner')"))
        connection.execute(sa.text("INSERT INTO task VALUES ('initial'), ('other')"))
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
            assert (
                connection.execute(sa.text("SELECT archive_origin FROM task WHERE id='initial'")).scalar_one() is None
            )
            connection.execute(
                sa.text(
                    "INSERT INTO evolution_import_receipt VALUES ('receipt', 'owner', 'other', 'fingerprint', '{}')"
                )
            )
            connection.execute(sa.text("DELETE FROM task WHERE id='other'"))
            assert not connection.execute(sa.text("SELECT * FROM evolution_import_receipt")).all()
            migration.downgrade()
            assert not sa.inspect(connection).has_table("evolution_import_receipt")
            assert connection.execute(sa.text("SELECT * FROM task")).one() == ("initial",)
    engine.dispose()


def test_single_version_from_project_preview_validates_project_revision(env):
    request = selection(env, "project").model_copy(update={"scope": "single", "task_id": env.versions[3].id})
    docs = inspected(env, pack(env, request))
    assert len(docs.inputs) == 1 and docs.inputs[0].version.number == 3
    assert docs.inputs[0].version.parent is None and docs.inputs[0].version.active
    env.versions[4].tag = "Changed after project inspection"
    env.db.add(env.versions[4])
    env.db.commit()
    with pytest.raises(HTTPException, match="stale"):
        pack(env, request)


def test_equal_inputs_within_the_same_version_have_no_forward_references(env):
    prefix = env.versions[0].input_data_path + "/knapsack/"
    env.store.files[prefix + "alternative.bin"] = env.store.files[prefix + "table.bin"]
    archive = pack(env, selection(env, "family"))
    docs = inspected(env, archive)
    first = docs.inputs[0].source
    assert (first / "alternative.bin").read_bytes() == (first / "table.bin").read_bytes()
    assert (docs.inputs[1].source / "table.bin").read_bytes() == (first / "table.bin").read_bytes()


def test_export_rejects_case_collision_hidden_by_shared_files(env):
    prefix = env.versions[2].input_data_path + "/knapsack/"
    env.store.files[prefix + "TABLE.bin"] = b"separate"
    with pytest.raises(HTTPException, match="invalid_structure"):
        pack(env, selection(env))
    assert not any(env.tmp.glob("*.zip"))


def test_blank_editor_project_can_be_reopened_and_reexported(env):
    from app.schemas.task import TaskCreate
    from app.services import chat_tune_service
    from app.services.task_service import _helpers, crud

    env.monkeypatch.setattr(_helpers, "storage", env.store)
    env.monkeypatch.setattr(chat_tune_service, "seed_initial_messages", lambda *_args, **_kwargs: None)
    source = crud.create_task(env.db, TaskCreate(project_id=env.project.id, name="Untitled experiment"), env.user)
    env.versions.append(source)
    docs = inspected(env, pack(env, selection(env, "single", len(env.versions) - 1)))
    assert docs.inputs[0].version.size == 0
    assert "missing_inputs" in docs.inputs[0].version.warnings
    restored = commit(env, docs)
    draft = env.db.get(models.Task, restored.task_id)
    assert draft.status == "uninitialized" and draft.archive_origin["has_evidence"] is False
    assert not draft.celery_task_id and draft.input_args["evolution"]["type"] == source.input_args["evolution"]["type"]
    env.user, env.project = env.foreign, env.db.get(models.Project, restored.project_id)
    env.versions.append(draft)
    again = inspected(env, pack(env, selection(env, "single", len(env.versions) - 1)))
    assert again.inputs[0].version.size == 0


def test_receipt_prevents_erasing_committed_inputs_after_lost_db_confirmation(env):
    docs = inspected(env, pack(env, selection(env, "single")))
    db_commit = env.db.commit

    def persist_then_disconnect():
        db_commit()
        raise ConnectionError("The database committed but the confirmation was lost")

    env.monkeypatch.setattr(env.db, "commit", persist_then_disconnect)
    result = commit(env, docs)
    assert result == commit(env, docs)
    task = env.db.get(models.Task, result.task_id)
    assert env.store.files[task.input_data_path + "/knapsack/version.txt"] == b"only 3"
    assert len(env.db.exec(select(models.Task)).all()) == 6


def test_failure_after_publishing_evidence_rolls_back_entire_workspace(env):
    task = env.versions[0]
    task.status = models.TaskStatus.COMPLETED
    env.db.add(task)
    env.db.commit()
    best = env.tmp / f"code_user-{env.user.id}" / str(task.id) / "llm4ad/run/best/code"
    best.mkdir(parents=True)
    (best / "solution.py").write_text("pass")
    original = env.store.files.copy()
    docs = inspected(env, pack(env, selection(env, "family")))

    def reject_commit():
        raise ConnectionError("Transaction failed")

    env.monkeypatch.setattr(env.db, "commit", reject_commit)
    with pytest.raises(ConnectionError):
        commit(env, docs)
    assert not list((env.tmp / f"code_user-{env.foreign.id}").glob("*"))
    assert env.store.files == original
    assert len(env.db.exec(select(models.Task)).all()) == 5
    assert not env.db.exec(select(models.EvolutionImportReceipt)).all()


def test_abort_during_inspection_reclaims_reservation_and_scratch_files(env):
    user_id = env.user.id
    key = transfers.reserve_upload(user_id, 30).transfer_id
    transfers.append_chunk(user_id, key, 0, b"x" * 30)
    folder = env.tmp / ".evolution-archives" / str(user_id) / str(key)
    called = []

    def cancel_while_busy(*_args, **_kwargs):
        transfers.discard(user_id, key)
        called.append(True)
        assert folder.is_dir()
        raise HTTPException(409, "cancelled")

    env.monkeypatch.setattr(transfers, "inspect_package", cancel_while_busy)
    with pytest.raises(HTTPException, match="cancelled"):
        transfers.inspect_upload(env.db, env.user, key, "zh")
    assert called and not folder.exists()


@pytest.mark.parametrize("results", [True, False])
def test_imported_reports_without_traces_never_contact_the_live_worker(env, results):
    from app.api.llm4ad.tasks import stream_task_logs
    from app.core import db as database
    from app.core import redis
    from app.services import report_service
    from app.services.task_service import get_task_logs, get_task_stats, memory_observability

    def no_runtime(*_args, **_kwargs):
        pytest.fail("Historical reports must not query a live Redis stream")

    env.monkeypatch.setattr(redis, "read_all_logs", no_runtime)
    env.monkeypatch.setattr(memory_observability, "read_all_logs", no_runtime)
    task = env.versions[3]
    task.status = models.TaskStatus.COMPLETED
    task.reports = {"summary": {"title": "Archived", "content": "A report with no event log."}}
    env.db.add(task)
    env.db.commit()
    docs = inspected(env, pack(env, selection(env, "single", history=False, results=results)))
    imported = commit(env, docs)
    parent = env.db.get(models.Task, imported.task_id)
    assert parent.status == ("completed" if results else "uninitialized")
    assert parent.archive_origin["has_evidence"] == results
    assert get_task_stats(env.db, parent.id, env.foreign).solution_count == 0
    assert not memory_observability._load_raw_logs(env.db, parent)
    env.monkeypatch.setattr(database, "engine", env.engine)
    assert report_service._get_task_logs(parent) == []
    for size in [0, 99]:
        logs = get_task_logs(env.db, parent.id, env.foreign, limit=size)
        assert logs.source == "db" and logs.entries == [] and not logs.has_more

    async def persisted():
        response = await stream_task_logs(env.db, env.foreign, parent.id)
        return [str(part) async for part in response.body_iterator]

    assert "already_persisted" in "".join(asyncio.run(persisted()))


def test_export_uses_tree_order_for_indistinguishable_timestamps(env):
    """Break timestamp ties like the tree, even when a descendant sorts first by ID."""
    root = env.versions[0]
    first, second, third = sorted(env.versions[1:4], key=lambda row: row.id)
    for row in (first, second, third):
        row.created_time = root.created_time
    first.parent_id = second.id
    second.parent_id = third.parent_id = root.id
    env.db.add_all([first, second, third])
    env.db.commit()
    rows = inspected(env, pack(env, selection(env))).preview.versions
    assert [v.name for v in rows] == [root.name, second.name, first.name, third.name]
    assert [v.parent for v in rows] == [None, "v0", "v1", "v0"]


@pytest.mark.parametrize("scope", ["family", "project", "single"])
def test_historical_task_without_an_accessible_root_keeps_only_surviving_branches(env, scope):
    """Do not join disconnected branches or import an inaccessible root's data."""
    root, first, second, child, other = env.versions
    root.project_id = env.other.id
    env.db.commit()
    path = pack(env, selection(env, scope))
    docs = inspected(env, path)
    by_name = {row.name: row for row in docs.preview.versions}
    assert root.name not in by_name
    assert (other.name in by_name) == (scope == "project")
    if scope == "single":
        assert list(by_name) == [child.name]
        assert by_name[child.name].parent is None
    else:
        for member in (first, second):
            row = by_name[member.name]
            assert row.parent is None and row.root == row.key
            assert "missing_root" in row.warnings
        assert by_name[child.name].parent == by_name[first.name].key
        assert by_name[child.name].active and by_name[second.name].active
    with zipfile.ZipFile(path) as archive:
        assert str(root.id).encode() not in archive.read("manifest.json")
        assert b"only 0" not in [archive.read(name) for name in archive.namelist() if name.endswith("/version.txt")]


def test_missing_root_does_not_allow_omitting_a_disconnected_cycle(env):
    """An unreachable cycle must fail the whole export instead of silently losing versions."""
    _, first, second, child, _ = env.versions
    first.group_id = second.group_id = child.group_id = uuid.uuid4()
    first.parent_id = child.id
    env.db.commit()
    with pytest.raises(HTTPException, match="invalid_structure"):
        selection(env, "project")


def test_deleted_parent_falls_back_to_the_family_root_with_a_notice(env):
    """Retain a historical descendant whose intermediate parent no longer exists."""
    row = env.versions[3]
    row.parent_id = uuid.uuid4()
    env.db.add(row)
    env.db.commit()
    docs = inspected(env, pack(env, selection(env)))
    assert docs.preview.versions[3].parent == "v0"
    assert "missing_parent" in docs.preview.versions[3].warnings
    assert "missing_parent" not in docs.preview.versions[1].warnings


@pytest.mark.parametrize("kind", ["untrusted_validation", "version_order", "version_number", "extra_script", "bad_script"])
def test_checked_native_zip_still_validates_domain_invariants(env, kind):
    """A matching checksum is no substitute for checking the imported contents."""
    from app.services.evolution_archive_format import ArchiveWriter

    path = pack(env, selection(env))
    changed = env.tmp / "other.zip"
    with zipfile.ZipFile(path) as source, ArchiveWriter(changed) as target:
        manifest = json.loads(source.read("manifest.json"))
        if kind == "untrusted_validation":
            target.write("versions/v0/source/validation.json", [b'{"passed":true}'])
        elif kind == "extra_script":
            target.write("versions/v0/script/analysis-0000000000000000/extra.py", [b"print(1)"])
        elif kind == "bad_script":
            for filename, content in project_scripts.bundle(b"print(1)", None).items():
                target.write(f"versions/v0/script/analysis-0000000000000000/{filename}", [content])
        elif kind == "version_number":
            manifest["versions"][-1]["number"] = 2**63
        else:
            manifest["versions"][1]["number"], manifest["versions"][2]["number"] = 2, 1
        target.json("manifest.json", manifest)
        for name in source.namelist():
            if name not in {"checksums.json", "manifest.json"}:
                target.write(name, [source.read(name)])
    with pytest.raises(HTTPException, match="invalid_structure"):
        inspected(env, changed)
    assert len(env.db.exec(select(models.Project)).all()) == 2


def test_filename_distinguishes_single_version_and_family_without_exposing_paths(env):
    """Keep the stored object path and the user-facing attachment name independent."""
    selected = env.versions[3]
    selected.name = "求解器/改进\r\n" + "a" * 200
    env.db.add(selected)
    env.db.commit()
    for scope, part in [("single", "-v3-"), ("family", "-family-")]:
        request = selection(env, scope)
        filename, _ = export.build_archive(
            env.db, env.user, request, env.tmp / f"{scope}.zip", progress=lambda _: None, check=lambda: None
        )
        assert filename.startswith("LLM4AD-背包实验-") and part in filename
        assert str(selected.id) not in filename and len(filename.encode()) <= 240
        assert not set(filename).intersection("/\\\r\n")


@pytest.mark.parametrize("archived", [True, False])
def test_paginated_history_orders_undated_and_tied_rows_like_the_full_graph(env, archived):
    """Legacy log rows missing their event time keep their place at page boundaries."""
    from app.services.task_service import get_task_logs

    task = env.versions[3]
    if archived:
        task.archive_origin = {"has_evidence": True}
        env.db.add(task)
    stamp = datetime(2026, 1, 20, tzinfo=UTC)
    for index, offset in enumerate([0, 1, 1, 2]):
        event_time = stamp + timedelta(seconds=offset)
        env.db.add(
            models.TaskLog(
                id=uuid.UUID(int=index + 1),
                task_id=task.id,
                type="generated",
                created_time=event_time if index in (0, 2) else stamp,
                timestamp=None if index in (0, 2) else event_time,
                data={"data": {"id": f"solution-{index}"}},
            )
        )
    env.db.commit()

    def fetch(limit, cursor=None):
        return get_task_logs(env.db, task.id, env.user, limit=limit, cursor=cursor, log_type=["generated"])

    expected = [f"solution-{i}" for i in range(4)]
    cursor = None
    paged = []
    for _ in expected:
        result = fetch(1, cursor)
        assert len(result.entries) == 1
        paged.insert(0, result.entries[0]["data"]["id"])
        cursor = result.next_cursor
        assert result.has_more is bool(cursor)
        if not cursor:
            break
    assert cursor is None
    assert paged == expected
    assert [item["data"]["id"] for item in fetch(0).entries] == expected


@pytest.mark.parametrize("surface", ["tree", "list", "status", "select", "copy"])
def test_project_versions_do_not_follow_a_moved_family_root(env, surface):
    """Only the current project's rows may participate in a version selection."""
    from app.services.task_service import auth, crud

    root, first, second, *_ = env.versions
    root.project_id = env.other.id
    first.status = models.TaskStatus.COMPLETED
    root.active_child_id = first.id
    env.db.commit()

    if surface == "tree":
        tree = crud.get_task_tree(env.db, root.id, env.foreign)
        assert not tree.children
        assert tree.root.active_child_id in (None, root.id)
    elif surface == "list":
        rows, total, counts, statuses = crud.list_tasks(env.db, env.other.id, env.foreign, 0, 10)
        assert total == 1 and rows[0].id == root.id and rows[0].active_child_id == root.id
        assert not counts.get(root.id) and statuses[root.id] == root.status
    elif surface == "status":
        assert auth.get_active_status(env.db, root) == root.status
    elif surface == "select":
        with pytest.raises(HTTPException) as exc:
            crud.set_active_child(env.db, root.id, env.foreign, second.id)
        assert exc.value.status_code == 404
    else:
        fork = crud.copy_task(env.db, second.id, env.user, is_child=True, copy_inputs=False)
        assert fork.project_id == second.project_id
        assert fork.group_id is None and fork.parent_id is None
    env.db.refresh(root)
    assert root.active_child_id == first.id
