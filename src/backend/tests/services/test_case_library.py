"""Exercise case library publication, versioning and import in isolation."""

from __future__ import annotations

import uuid
import zipfile

import pytest
from sqlmodel import Session, SQLModel, select

from app import models
from app.schemas.case_library import DraftCreate, DraftUpdate, ImportRequest, UploadSource
from app.services import evolution_archive_import
from app.services.case_library import catalog, importer, publishing
from tests.services.test_autodesign_service import (  # noqa: F401
    config,
    entries,
    environment,
    make_task,
)


@pytest.fixture
def case_env(request, monkeypatch):
    """Add only catalog tables to the existing SQLite project fixture."""
    base = request.getfixturevalue("environment")
    tables = [
        model.__table__
        for model in (
            models.CaseLibraryEntry,
            models.CaseLibraryVersion,
            models.CaseLibraryVersionContent,
            models.CaseLibraryTag,
            models.CaseLibraryVersionTag,
            models.CaseLibraryAsset,
            models.CaseLibraryVersionAsset,
            models.CaseLibraryImport,
            models.CaseLibraryEvent,
            models.EvolutionImportReceipt,
            models.Permission,
            models.Role,
            models.RolePermissionLink,
            models.UserRoleLink,
        )
    ]
    engine = base.db.get_bind()
    SQLModel.metadata.create_all(engine, tables=tables)
    monkeypatch.setattr(evolution_archive_import, "storage", base.storage)
    base.user.is_superuser = True
    base.user.full_name = "Reviewer"
    base.other.full_name = "Author"
    base.db.add(base.user)
    base.db.add(base.other)
    base.db.commit()
    observer = models.User(email="case-observer@example.com", hashed_password="unused", full_name="Observer")
    base.db.add(observer)
    base.db.commit()
    base.db.refresh(observer)
    base.observer = observer
    return base


@pytest.fixture
def archive(request, tmp_path):
    sample_entries = request.getfixturevalue("entries")
    path = tmp_path / "example.zip"
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in sample_entries.items():
            zf.writestr(f"source/{name}", data)
    return path


def _payload(title: str = "Knapsack case", *, license_key: str = "MIT", readme: str = "Useful README"):
    return DraftCreate(
        title=title,
        summary="A reusable optimisation task.",
        readme_markdown=readme,
        license_key=license_key,
        rights_confirmed=True,
        tags=["optimization"],
        source=UploadSource(transfer_id=uuid.uuid4()),
    )


def _draft(env, archive, title="Knapsack case", *, entry_id=None, **kwargs):
    entry, version = publishing.create_draft(
        env.db,
        env.other,
        _payload(title, **kwargs),
        entry_id=entry_id,
        archive_path=archive,
    )
    return entry, version


def _published(env, archive, title="Knapsack case"):
    entry, version = _draft(env, archive, title)
    version = publishing.submit_version(env.db, env.other, version.id)
    return entry, publishing.review_version(env.db, env.user, version.id, approve=True, reason=None)


def test_pending_and_rejected_version_does_not_replace_current(case_env, archive):
    entry, v1 = _published(case_env, archive, "Versioned case")
    assert entry.current_version_id == v1.id

    _, v2 = _draft(case_env, archive, "Versioned case", entry_id=entry.id)
    v2 = publishing.submit_version(case_env.db, case_env.other, v2.id)
    case_env.db.refresh(entry)
    assert entry.current_version_id == v1.id

    publishing.review_version(case_env.db, case_env.user, v2.id, approve=False, reason="Add a clearer README")
    case_env.db.refresh(entry)
    assert entry.current_version_id == v1.id
    detail = catalog.get_case(case_env.db, case_env.observer, slug=entry.slug)
    assert detail.version
    assert detail.version.number == 1


def test_one_pending_review_and_author_cannot_self_approve(case_env, archive):
    entry, first = _draft(case_env, archive)
    publishing.submit_version(case_env.db, case_env.other, first.id)
    _, second = _draft(case_env, archive, entry_id=entry.id)
    with pytest.raises(Exception) as conflict:
        publishing.submit_version(case_env.db, case_env.other, second.id)
    assert getattr(conflict.value, "status_code", None) == 409

    from app.models.rbac import Permission, Role, RolePermissionLink, UserRoleLink
    from app.services.case_library.common import REVIEW_PERMISSION

    reviewer = models.User(email="limited-reviewer@example.com", hashed_password="unused", full_name="Limited")
    permission = Permission(name=REVIEW_PERMISSION, description="review")
    role = Role(name="case-reviewer")
    case_env.db.add_all([reviewer, permission, role])
    case_env.db.commit()
    case_env.db.refresh(reviewer)
    case_env.db.refresh(permission)
    case_env.db.refresh(role)
    case_env.db.add(RolePermissionLink(role_id=role.id, permission_id=permission.id))
    case_env.db.add(UserRoleLink(user_id=reviewer.id, role_id=role.id))
    case_env.db.commit()

    own_entry, own_version = publishing.create_draft(
        case_env.db,
        reviewer,
        _payload("Reviewer's own case"),
        archive_path=archive,
    )
    publishing.submit_version(case_env.db, reviewer, own_version.id)
    with pytest.raises(Exception) as self_review:
        publishing.review_version(case_env.db, reviewer, own_version.id, approve=True, reason=None)
    assert getattr(self_review.value, "status_code", None) == 403
    assert case_env.db.get(models.CaseLibraryVersion, own_version.id).status == "in_review"

    # A platform superuser can clear the single-admin deployment's own community submission.
    super_entry, super_version = publishing.create_draft(
        case_env.db,
        case_env.user,
        _payload("Superuser's own case"),
        archive_path=archive,
    )
    publishing.submit_version(case_env.db, case_env.user, super_version.id)
    approved = publishing.review_version(
        case_env.db, case_env.user, super_version.id, approve=True, reason="single-admin deployment"
    )
    assert approved.status == "published"
    case_env.db.refresh(super_entry)
    assert super_entry.current_version_id == super_version.id


def test_tag_facets_only_count_listed_current_versions(case_env, archive):
    entry, _ = _published(case_env, archive, "Facet one")
    _published(case_env, archive, "Facet two")

    facets = catalog.list_tags(case_env.db)
    assert [(facet.key, facet.count) for facet in facets] == [("optimization", 2)]

    publishing.change_entry_status(case_env.db, case_env.other, entry.id, "unlist", None)
    _draft(case_env, archive, "Unpublished facet")
    facets = catalog.list_tags(case_env.db)
    assert [(facet.key, facet.count) for facet in facets] == [("optimization", 1)]


def test_withdraw_current_does_not_fall_back_to_older_version(case_env, archive):
    entry, v1 = _published(case_env, archive, "No fallback")
    _, v2 = _draft(case_env, archive, "No fallback", entry_id=entry.id)
    v2 = publishing.submit_version(case_env.db, case_env.other, v2.id)
    publishing.review_version(case_env.db, case_env.user, v2.id, approve=True, reason=None)
    publishing.withdraw_version(case_env.db, case_env.other, v2.id, "withdrawn by author")
    case_env.db.refresh(entry)
    assert entry.current_version_id is None
    assert case_env.db.get(models.CaseLibraryVersion, v1.id).status == "published"


def test_unlisted_case_is_hidden_and_suspended_cannot_be_relisted_by_owner(case_env, archive):
    entry, _ = _published(case_env, archive, "Hidden case")
    publishing.change_entry_status(case_env.db, case_env.other, entry.id, "unlist", None)
    assert (
        catalog.list_cases(case_env.db, kind=None, tag=None, query=None, sort="newest", limit=20, offset=0).total == 0
    )
    publishing.change_entry_status(case_env.db, case_env.other, entry.id, "relist", None)
    assert (
        catalog.list_cases(case_env.db, kind=None, tag=None, query=None, sort="newest", limit=20, offset=0).total == 1
    )

    publishing.change_entry_status(case_env.db, case_env.user, entry.id, "suspend", "policy")
    with pytest.raises(Exception) as denied:
        publishing.change_entry_status(case_env.db, case_env.other, entry.id, "relist", None)
    assert getattr(denied.value, "status_code", None) == 409


def test_private_draft_is_not_visible_to_another_user(case_env, archive):
    entry, version = _draft(case_env, archive)
    with pytest.raises(Exception) as hidden:
        catalog.get_case(case_env.db, case_env.observer, slug=entry.slug)
    assert getattr(hidden.value, "status_code", None) == 404
    with pytest.raises(Exception) as forbidden:
        publishing.update_draft(case_env.db, case_env.observer, version.id, DraftUpdate(title="Nope"))
    assert getattr(forbidden.value, "status_code", None) == 403


def test_import_creates_new_project_and_remains_after_source_is_suspended(case_env, archive):
    entry, version = _published(case_env, archive, "Importable case")
    request = ImportRequest(request_id=uuid.uuid4())
    stored = importer.import_version(case_env.db, case_env.observer, version.id, request)
    assert stored.project_id is not None
    assert stored.selected_task_id is not None
    project = case_env.db.get(models.Project, stored.project_id)
    assert project is not None and project.user_id == case_env.observer.id
    assert project.name

    again = importer.import_version(case_env.db, case_env.observer, version.id, request)
    assert again.id == stored.id
    count = len(case_env.db.exec(select(models.Project).where(models.Project.user_id == case_env.observer.id)).all())
    assert count == 1

    publishing.change_entry_status(case_env.db, case_env.user, entry.id, "suspend", "no longer listed")
    assert case_env.db.get(models.Project, stored.project_id) is not None
    origin = catalog.get_case(case_env.db, case_env.user, entry_id=entry.id)
    assert origin.status == "suspended"


def test_import_can_append_a_task_to_an_owned_existing_project(case_env, archive):
    _, version = _published(case_env, archive, "Existing project import")
    project = models.Project(name="Existing workspace", user_id=case_env.observer.id)
    case_env.db.add(project)
    case_env.db.commit()
    case_env.db.refresh(project)

    request = ImportRequest(
        request_id=uuid.uuid4(),
        project_id=project.id,
        name="Imported case task",
    )
    stored = importer.import_version(case_env.db, case_env.observer, version.id, request)
    assert stored.project_id == project.id
    task = case_env.db.get(models.Task, stored.selected_task_id)
    assert task is not None
    assert task.project_id == project.id
    assert task.name == "Imported case task"
    projects = case_env.db.exec(select(models.Project).where(models.Project.user_id == case_env.observer.id)).all()
    assert [item.id for item in projects] == [project.id]


def test_import_rejects_an_existing_project_owned_by_someone_else(case_env, archive):
    _, version = _published(case_env, archive, "Protected project import")
    project = models.Project(name="Other workspace", user_id=case_env.other.id)
    case_env.db.add(project)
    case_env.db.commit()
    case_env.db.refresh(project)

    with pytest.raises(Exception) as denied:
        importer.import_version(
            case_env.db,
            case_env.observer,
            version.id,
            ImportRequest(request_id=uuid.uuid4(), project_id=project.id),
        )
    assert getattr(denied.value, "status_code", None) == 403
    assert not case_env.db.exec(
        select(models.CaseLibraryImport).where(models.CaseLibraryImport.project_id == project.id)
    ).all()


def test_official_version_publishes_directly_and_requires_permission(case_env, archive):
    with pytest.raises(Exception) as denied:
        publishing.create_draft(
            case_env.db,
            case_env.other,
            _payload("Official case"),
            kind=models.CaseKind.OFFICIAL,
            archive_path=archive,
            publish_official=True,
        )
    assert getattr(denied.value, "status_code", None) == 403

    entry, version = publishing.create_draft(
        case_env.db,
        case_env.user,
        _payload("Official case"),
        kind=models.CaseKind.OFFICIAL,
        archive_path=archive,
        publish_official=True,
    )
    case_env.db.refresh(entry)
    assert version.status == "published"
    assert entry.current_version_id == version.id


def test_http_review_flow_uses_catalog_contracts(case_env, archive):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api.deps import get_current_user, get_db
    from app.api.llm4ad.case_library import router

    entry, version = _draft(case_env, archive, "HTTP reviewed case")

    def client_for(user):
        app = FastAPI()
        app.include_router(router, prefix="/api/v1/llm4ad")

        def current_user():
            return user

        app.dependency_overrides[get_db] = lambda: case_env.db
        app.dependency_overrides[get_current_user] = current_user
        return TestClient(app)

    author = client_for(case_env.other)
    reviewer = client_for(case_env.user)
    observer = client_for(case_env.observer)

    assert observer.get(f"/api/v1/llm4ad/case-library/versions/{version.id}").status_code == 404
    updated = author.patch(
        f"/api/v1/llm4ad/case-library/versions/{version.id}",
        json={"title": "HTTP reviewed case v2"},
    )
    assert updated.status_code == 200
    submitted = author.post(f"/api/v1/llm4ad/case-library/versions/{version.id}/submit")
    assert submitted.status_code == 200
    assert submitted.json()["status"] == "in_review"

    queue = reviewer.get("/api/v1/llm4ad/case-library/review/queue")
    assert queue.status_code == 200
    assert any(item["version"]["id"] == str(version.id) for item in queue.json()["items"])

    approved = reviewer.post(
        f"/api/v1/llm4ad/case-library/review/{version.id}",
        json={"approve": True, "reason": "checked"},
    )
    assert approved.status_code == 200
    assert approved.json()["status"] == "published"

    listed = observer.get("/api/v1/llm4ad/case-library/cases")
    assert listed.status_code == 200
    assert listed.json()["total"] == 1
    card_version = listed.json()["items"][0]["version"]
    assert card_version["title"] == "HTTP reviewed case v2"
    assert "readme_markdown" not in card_version

    tags = observer.get("/api/v1/llm4ad/case-library/tags")
    assert tags.status_code == 200
    assert tags.json() == [{"key": "optimization", "label": "optimization", "count": 1}]


def test_http_upload_promotes_transfer_and_serves_only_published_bytes(case_env, archive):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api.deps import get_current_user, get_db
    from app.api.llm4ad.case_library import router
    from app.services import evolution_archive_transfers as uploads

    def client_for(user):
        app = FastAPI()
        app.include_router(router, prefix="/api/v1/llm4ad")

        def current_user():
            return user

        app.dependency_overrides[get_db] = lambda: case_env.db
        app.dependency_overrides[get_current_user] = current_user
        return TestClient(app)

    author = client_for(case_env.other)
    reviewer = client_for(case_env.user)
    observer = client_for(case_env.observer)
    payload_bytes = archive.read_bytes()
    upload = uploads.reserve_upload(case_env.other.id, len(payload_bytes))
    uploads.append_chunk(case_env.other.id, upload.transfer_id, 0, payload_bytes)
    response = author.post(
        "/api/v1/llm4ad/case-library/cases",
        json={
            "title": "Uploaded via HTTP",
            "summary": "route test",
            "readme_markdown": "README",
            "license_key": "MIT",
            "rights_confirmed": True,
            "tags": ["testing"],
            "source": {"kind": "upload", "transfer_id": str(upload.transfer_id)},
            "auto_submit": True,
        },
    )
    assert response.status_code == 201, response.text
    version = response.json()
    assert version["status"] == "in_review"
    assert version["build_state"] == "ready"
    assert any(asset["role"] == "archive" for asset in version["assets"])
    assert observer.get(f"/api/v1/llm4ad/case-library/versions/{version['id']}/archive").status_code == 404

    assert (
        reviewer.post(
            f"/api/v1/llm4ad/case-library/review/{version['id']}",
            json={"approve": True, "reason": None},
        ).status_code
        == 200
    )
    download = observer.get(f"/api/v1/llm4ad/case-library/versions/{version['id']}/archive")
    assert download.status_code == 200
    assert download.content == payload_bytes


def test_project_source_is_packaged_and_attached_in_background(case_env, monkeypatch, request):
    from app.schemas.case_library import DraftCreate, ProjectSource
    from app.services import evolution_archive_export
    from app.services.case_library import builds
    from app.services.evolution_archive_export import get_options

    task = request.getfixturevalue("make_task")(owner=case_env.other)
    monkeypatch.setattr(evolution_archive_export, "storage", case_env.storage)
    monkeypatch.setattr(
        case_env.storage,
        "iter_download",
        lambda key: iter([case_env.storage.files[key]]),
        raising=False,
    )
    monkeypatch.setattr(builds, "engine", case_env.db.get_bind())
    options = get_options(case_env.db, case_env.other, task.project_id, task.id)
    payload = DraftCreate(
        title="Project built case",
        summary="built from an existing project",
        readme_markdown="Useful README",
        license_key="MIT",
        rights_confirmed=True,
        source=ProjectSource(
            project_id=task.project_id,
            task_id=task.id,
            revision=options.revision,
            history=False,
            logs=True,
        ),
    )
    _, version = publishing.create_draft(case_env.db, case_env.other, payload)
    assert version.source["selection"]["logs"] is True
    assert version.validation_report["state"] == "building"
    builds.complete_project_draft(version.id, case_env.other.id, auto_submit=True)
    case_env.db.expire_all()
    version = case_env.db.get(models.CaseLibraryVersion, version.id)
    assert version.validation_report["state"] == "ready"
    assert version.status == "in_review"
    assets = case_env.db.exec(
        select(models.CaseLibraryVersionAsset).where(models.CaseLibraryVersionAsset.version_id == version.id)
    ).all()
    assert len(assets) == 1


def test_delete_last_draft_after_entry_event_keeps_entry(case_env, archive):
    entry, version = _draft(case_env, archive, "Historic draft")
    publishing.change_entry_status(case_env.db, case_env.other, entry.id, "unlist", None)
    publishing.delete_draft(case_env.db, case_env.other, version.id)
    assert case_env.db.get(models.CaseLibraryEntry, entry.id) is not None
    remaining = case_env.db.exec(
        select(models.CaseLibraryVersion).where(models.CaseLibraryVersion.entry_id == entry.id)
    ).all()
    assert remaining == []


def test_update_draft_ignores_explicit_null_for_required_fields(case_env, archive):
    _, version = _draft(case_env, archive, "Null safe draft", license_key="Apache-2.0")
    updated = publishing.update_draft(
        case_env.db,
        case_env.other,
        version.id,
        DraftUpdate(title=None, summary=None, license_key=None, locale=None),
    )
    assert updated.license_key == "Apache-2.0"
    content = case_env.db.exec(
        select(models.CaseLibraryVersionContent).where(models.CaseLibraryVersionContent.version_id == version.id)
    ).one()
    assert content.title == "Null safe draft"
    assert content.locale == "zh-CN"


def test_detail_history_excludes_drafts_and_uses_light_summaries(case_env, archive):
    entry, v1 = _published(case_env, archive, "History case")
    _draft(case_env, archive, "History case", entry_id=entry.id)
    detail = catalog.get_case(case_env.db, case_env.other, slug=entry.slug)
    assert detail.version is not None
    assert detail.version.readme_markdown == "Useful README"
    assert [item.id for item in detail.versions] == [v1.id]
    assert not hasattr(detail.versions[0], "readme_markdown")
    mine_entries = catalog.my_entries(case_env.db, case_env.other)
    assert [item.id for item in mine_entries] == [entry.id]
    assert mine_entries[0].version is not None
    assert not hasattr(mine_entries[0].version, "readme_markdown")


def test_suspend_requires_a_reason(case_env, archive):
    entry, _ = _published(case_env, archive, "Suspended without reason")
    with pytest.raises(Exception) as exc:
        publishing.change_entry_status(case_env.db, case_env.user, entry.id, "suspend", None)
    assert getattr(exc.value, "status_code", None) == 400


def test_admin_can_list_and_restore_suspended_cases(case_env, archive):
    entry, _ = _published(case_env, archive, "Restored case")
    publishing.change_entry_status(case_env.db, case_env.user, entry.id, "suspend", "policy")
    assert (
        catalog.list_cases(case_env.db, kind=None, tag=None, query=None, sort="newest", limit=20, offset=0).total == 0
    )

    suspended = catalog.review_cases(case_env.db, case_env.user, status=models.CaseStatus.SUSPENDED)
    assert [item.id for item in suspended] == [entry.id]
    assert suspended[0].status_reason == "policy"
    assert suspended[0].status_actor_name == "Reviewer"
    assert suspended[0].status_changed_at is not None
    with pytest.raises(Exception) as forbidden:
        catalog.review_cases(case_env.db, case_env.other, status=models.CaseStatus.SUSPENDED)
    assert getattr(forbidden.value, "status_code", None) == 403

    restored = publishing.change_entry_status(case_env.db, case_env.user, entry.id, "restore", None)
    assert restored.status == models.CaseStatus.ACTIVE
    assert (
        catalog.list_cases(case_env.db, kind=None, tag=None, query=None, sort="newest", limit=20, offset=0).total == 1
    )


def test_restoring_a_suspended_unlisted_case_stays_unlisted(case_env, archive):
    entry, _ = _published(case_env, archive, "Unlisted before suspension")
    publishing.change_entry_status(case_env.db, case_env.other, entry.id, "unlist", None)
    publishing.change_entry_status(case_env.db, case_env.user, entry.id, "suspend", "policy")
    restored = publishing.change_entry_status(case_env.db, case_env.user, entry.id, "restore", None)
    assert restored.status == models.CaseStatus.UNLISTED


def test_official_create_failure_does_not_leave_an_entry(case_env, archive):
    payload = _payload("Broken official").model_copy(update={"rights_confirmed": False})
    with pytest.raises(Exception) as exc:
        publishing.create_draft(
            case_env.db,
            case_env.user,
            payload,
            kind=models.CaseKind.OFFICIAL,
            archive_path=archive,
            publish_official=True,
        )
    assert getattr(exc.value, "status_code", None) == 400
    assert getattr(exc.value, "detail", None) == "rights_required"
    official_entries = case_env.db.exec(
        select(models.CaseLibraryEntry).where(models.CaseLibraryEntry.kind == models.CaseKind.OFFICIAL)
    ).all()
    assert official_entries == []
    versions = case_env.db.exec(select(models.CaseLibraryVersion)).all()
    assert versions == []


def test_official_draft_cannot_enter_community_review(case_env, archive):
    _, version = publishing.create_draft(
        case_env.db,
        case_env.user,
        _payload("Official review bypass"),
        kind=models.CaseKind.OFFICIAL,
        archive_path=archive,
    )
    with pytest.raises(Exception) as exc:
        publishing.submit_version(case_env.db, case_env.user, version.id)
    assert getattr(exc.value, "status_code", None) == 409
    assert getattr(exc.value, "detail", None) == "official_direct_publish_required"
    case_env.db.expire_all()
    assert case_env.db.get(models.CaseLibraryVersion, version.id).status == "draft"


def test_suspended_case_blocks_submission_approval_and_official_publish(case_env, archive):
    entry, _ = _published(case_env, archive, "Suspended lifecycle")
    _, pending = _draft(case_env, archive, "Suspended lifecycle", entry_id=entry.id)
    pending = publishing.submit_version(case_env.db, case_env.other, pending.id)
    publishing.change_entry_status(case_env.db, case_env.user, entry.id, "suspend", "policy")

    with pytest.raises(Exception) as review:
        publishing.review_version(case_env.db, case_env.user, pending.id, approve=True, reason=None)
    assert getattr(review.value, "status_code", None) == 409
    assert getattr(review.value, "detail", None) == "suspended"
    case_env.db.expire_all()
    assert case_env.db.get(models.CaseLibraryVersion, pending.id).status == "in_review"

    _, next_draft = _draft(case_env, archive, "Suspended lifecycle", entry_id=entry.id)
    with pytest.raises(Exception) as submit:
        publishing.submit_version(case_env.db, case_env.other, next_draft.id)
    assert getattr(submit.value, "status_code", None) == 409
    assert getattr(submit.value, "detail", None) == "suspended"

    official_entry, _ = publishing.create_draft(
        case_env.db,
        case_env.user,
        _payload("Suspended official"),
        kind=models.CaseKind.OFFICIAL,
        archive_path=archive,
        publish_official=True,
    )
    publishing.change_entry_status(case_env.db, case_env.user, official_entry.id, "suspend", "policy")
    _, official_draft = publishing.create_draft(
        case_env.db,
        case_env.user,
        _payload("Suspended official"),
        kind=models.CaseKind.OFFICIAL,
        entry_id=official_entry.id,
        archive_path=archive,
    )
    with pytest.raises(Exception) as publish:
        publishing.publish_official_now(case_env.db, case_env.user, official_draft.id)
    assert getattr(publish.value, "status_code", None) == 409
    assert getattr(publish.value, "detail", None) == "suspended"


def test_whitespace_title_reports_title_required(case_env, archive):
    _, version = _draft(case_env, archive, "Whitespace title")
    content = case_env.db.exec(
        select(models.CaseLibraryVersionContent).where(models.CaseLibraryVersionContent.version_id == version.id)
    ).one()
    content.title = "   "
    case_env.db.add(content)
    case_env.db.commit()
    with pytest.raises(Exception) as exc:
        publishing.submit_version(case_env.db, case_env.other, version.id)
    assert getattr(exc.value, "status_code", None) == 400
    assert getattr(exc.value, "detail", None) == "title_required"


def test_upload_validation_failure_releases_transfer(case_env, archive, monkeypatch):
    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient

    from app.api.deps import get_current_user, get_db
    from app.api.llm4ad.case_library import router
    from app.services import evolution_archive_transfers as uploads

    def fail(*_args, **_kwargs):
        raise HTTPException(409, "invalid_structure")

    monkeypatch.setattr(publishing, "create_draft", fail)

    app = FastAPI()
    app.include_router(router, prefix="/api/v1/llm4ad")
    app.dependency_overrides[get_db] = lambda: case_env.db
    app.dependency_overrides[get_current_user] = lambda: case_env.other
    client = TestClient(app)

    payload_bytes = archive.read_bytes()
    upload = uploads.reserve_upload(case_env.other.id, len(payload_bytes))
    uploads.append_chunk(case_env.other.id, upload.transfer_id, 0, payload_bytes)
    response = client.post(
        "/api/v1/llm4ad/case-library/cases",
        json={
            "title": "Uploaded via HTTP",
            "summary": "route test",
            "readme_markdown": "README",
            "license_key": "MIT",
            "rights_confirmed": True,
            "source": {"kind": "upload", "transfer_id": str(upload.transfer_id)},
        },
    )
    assert response.status_code == 409
    with pytest.raises(Exception) as gone:
        uploads.append_chunk(case_env.other.id, upload.transfer_id, 0, b"x")
    assert getattr(gone.value, "status_code", None) == 404


def test_background_official_publish_error_keeps_ready_archive(case_env, monkeypatch, request):
    from fastapi import HTTPException

    from app.schemas.case_library import DraftCreate, ProjectSource
    from app.services import evolution_archive_export
    from app.services.case_library import builds
    from app.services.evolution_archive_export import get_options

    task = request.getfixturevalue("make_task")(owner=case_env.user)
    monkeypatch.setattr(evolution_archive_export, "storage", case_env.storage)
    monkeypatch.setattr(
        case_env.storage,
        "iter_download",
        lambda key: iter([case_env.storage.files[key]]),
        raising=False,
    )
    monkeypatch.setattr(builds, "engine", case_env.db.get_bind())
    options = get_options(case_env.db, case_env.user, task.project_id, task.id)
    payload = DraftCreate(
        title="Official project case",
        summary="built from an existing project",
        readme_markdown="Useful README",
        license_key="MIT",
        rights_confirmed=True,
        source=ProjectSource(
            project_id=task.project_id,
            task_id=task.id,
            revision=options.revision,
            history=False,
        ),
    )
    _, version = publishing.create_draft(
        case_env.db,
        case_env.user,
        payload,
        kind=models.CaseKind.OFFICIAL,
    )
    monkeypatch.setattr(
        builds,
        "publish_official_now",
        lambda *args, **kwargs: (_ for _ in ()).throw(HTTPException(400, "rights_required")),
    )
    builds.complete_project_draft(version.id, case_env.user.id, publish_official=True)
    case_env.db.expire_all()
    stored = case_env.db.get(models.CaseLibraryVersion, version.id)
    assert stored.status == "draft"
    assert stored.validation_report["state"] == "ready"
    assert stored.validation_report["publish_error"] == "rights_required"
    assert "detail" not in stored.validation_report


def test_official_management_lists_suspension_metadata(case_env, archive):
    entry, _ = publishing.create_draft(
        case_env.db,
        case_env.user,
        _payload("Official suspended case"),
        kind=models.CaseKind.OFFICIAL,
        archive_path=archive,
        publish_official=True,
    )
    publishing.change_entry_status(case_env.db, case_env.user, entry.id, "suspend", "official policy")
    items = catalog.official_entries(case_env.db, case_env.user)
    assert [item.id for item in items] == [entry.id]
    assert items[0].status_reason == "official policy"
    assert items[0].status_actor_name == "Reviewer"
    assert items[0].status_changed_at is not None


def test_locked_version_read_refreshes_stale_identity_map(case_env, archive):
    from app.services.case_library.common import version_for

    _, version = _draft(case_env, archive, "Lock refresh")
    assert version.status == models.VersionStatus.DRAFT

    with Session(case_env.db.get_bind()) as other:
        changed = other.get(models.CaseLibraryVersion, version.id)
        changed.status = models.VersionStatus.IN_REVIEW
        other.add(changed)
        other.commit()

    locked = version_for(case_env.db, version.id, lock=True)
    assert locked.status == models.VersionStatus.IN_REVIEW


def test_delete_draft_cleans_only_unreferenced_assets(case_env, archive):
    from app.services.case_library import storage

    entry, first = _draft(case_env, archive, "Shared archive")
    asset_id = case_env.db.exec(
        select(models.CaseLibraryVersionAsset.asset_id).where(models.CaseLibraryVersionAsset.version_id == first.id)
    ).one()
    asset = case_env.db.get(models.CaseLibraryAsset, asset_id)
    path = storage.asset_path(asset)
    assert path.is_file()

    _, second = _draft(case_env, archive, "Shared archive", entry_id=entry.id)
    second_asset_id = case_env.db.exec(
        select(models.CaseLibraryVersionAsset.asset_id).where(models.CaseLibraryVersionAsset.version_id == second.id)
    ).one()
    assert second_asset_id == asset_id

    publishing.delete_draft(case_env.db, case_env.other, first.id)
    assert case_env.db.get(models.CaseLibraryAsset, asset_id) is not None
    assert path.is_file()

    publishing.delete_draft(case_env.db, case_env.other, second.id)
    assert case_env.db.get(models.CaseLibraryAsset, asset_id) is None
    assert not path.exists()
