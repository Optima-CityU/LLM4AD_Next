"""Add curated case library tables.

Revision ID: f1c2d3e4a5b6
Revises: e77bc4dd6102
Create Date: 2026-12-25
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "f1c2d3e4a5b6"
down_revision: str | None = "e77bc4dd6102"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _times() -> list[sa.Column]:
    return [
        sa.Column("created_time", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_time", sa.DateTime(timezone=True), nullable=False),
    ]


def upgrade() -> None:
    """Create catalog identity, immutable versions, assets and history."""
    op.create_table(
        "case_library_entry",
        *_times(),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("slug", sa.String(length=80), nullable=False),
        sa.Column("kind", sa.String(length=16), nullable=False, server_default="community"),
        sa.Column("owner_id", sa.Uuid(), nullable=True),
        sa.Column("status", sa.String(length=16), nullable=False, server_default="active"),
        sa.Column("current_version_id", sa.Uuid(), nullable=True),
        sa.ForeignKeyConstraint(["owner_id"], ["user.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("slug", name="uq_case_library_entry_slug"),
    )
    op.create_index("ix_case_library_entry_owner_id", "case_library_entry", ["owner_id"])
    op.create_index("ix_case_library_entry_status", "case_library_entry", ["status"])
    op.create_index("ix_case_library_entry_kind_status", "case_library_entry", ["kind", "status"])

    op.create_table(
        "case_library_version",
        *_times(),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("entry_id", sa.Uuid(), nullable=False),
        sa.Column("version_number", sa.Integer(), nullable=True),
        sa.Column("status", sa.String(length=16), nullable=False, server_default="draft"),
        sa.Column("default_locale", sa.String(length=16), nullable=False, server_default="zh-CN"),
        sa.Column("author_name", sa.String(length=255), nullable=False, server_default=""),
        sa.Column("license_key", sa.String(length=64), nullable=False, server_default=""),
        sa.Column("license_text", sa.Text(), nullable=True),
        sa.Column("rights_confirmed_by_id", sa.Uuid(), nullable=True),
        sa.Column("rights_confirmed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("validation_report", sa.JSON(), nullable=True),
        sa.Column("source", sa.JSON(), nullable=True),
        sa.Column("created_by_id", sa.Uuid(), nullable=True),
        sa.Column("submitted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("version_number IS NULL OR version_number >= 1", name="ck_case_library_version_number"),
        sa.ForeignKeyConstraint(["entry_id"], ["case_library_entry.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["rights_confirmed_by_id"], ["user.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["created_by_id"], ["user.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("entry_id", "version_number", name="uq_case_library_version_number"),
    )
    op.create_index("ix_case_library_version_entry_id", "case_library_version", ["entry_id"])
    op.create_index("ix_case_library_version_status", "case_library_version", ["status"])
    op.create_index("ix_case_library_version_queue", "case_library_version", ["status", "submitted_at"])
    op.create_index("ix_case_library_version_published", "case_library_version", ["status", "published_at"])
    op.create_index(
        "uq_case_library_version_in_review",
        "case_library_version",
        ["entry_id"],
        unique=True,
        postgresql_where=sa.text("status = 'in_review'"),
        sqlite_where=sa.text("status = 'in_review'"),
    )
    op.create_foreign_key(
        "fk_case_library_entry_current_version",
        "case_library_entry",
        "case_library_version",
        ["current_version_id"],
        ["id"],
        ondelete="SET NULL",
    )

    op.create_table(
        "case_library_version_content",
        *_times(),
        sa.Column("version_id", sa.Uuid(), nullable=False),
        sa.Column("locale", sa.String(length=16), nullable=False),
        sa.Column("title", sa.String(length=160), nullable=False),
        sa.Column("summary", sa.String(length=1000), nullable=False, server_default=""),
        sa.Column("readme_markdown", sa.Text(), nullable=False, server_default=""),
        sa.Column("changelog", sa.Text(), nullable=True),
        sa.ForeignKeyConstraint(["version_id"], ["case_library_version.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("version_id", "locale"),
    )

    op.create_table(
        "case_library_tag",
        *_times(),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("key", sa.String(length=64), nullable=False),
        sa.Column("label", sa.String(length=64), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("key", name="uq_case_library_tag_key"),
    )

    op.create_table(
        "case_library_version_tag",
        sa.Column("version_id", sa.Uuid(), nullable=False),
        sa.Column("tag_id", sa.Uuid(), nullable=False),
        sa.ForeignKeyConstraint(["version_id"], ["case_library_version.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["tag_id"], ["case_library_tag.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("version_id", "tag_id"),
    )
    op.create_index("ix_case_library_version_tag_tag_id", "case_library_version_tag", ["tag_id"])

    op.create_table(
        "case_library_asset",
        *_times(),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("sha256", sa.String(length=64), nullable=False),
        sa.Column("byte_size", sa.BigInteger(), nullable=False),
        sa.Column("media_type", sa.String(length=128), nullable=False),
        sa.Column("storage_key", sa.String(length=255), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("sha256", name="uq_case_library_asset_sha256"),
        sa.UniqueConstraint("storage_key", name="uq_case_library_asset_storage_key"),
    )

    op.create_table(
        "case_library_version_asset",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("version_id", sa.Uuid(), nullable=False),
        sa.Column("asset_id", sa.Uuid(), nullable=False),
        sa.Column("role", sa.String(length=24), nullable=False, server_default="archive"),
        sa.Column("position", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("alt_text", sa.String(length=255), nullable=True),
        sa.Column("attributes", sa.JSON(), nullable=True),
        sa.Column("created_time", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("position >= 0", name="ck_case_library_version_asset_position"),
        sa.ForeignKeyConstraint(["version_id"], ["case_library_version.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["asset_id"], ["case_library_asset.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("version_id", "role", "position", name="uq_case_library_version_asset_position"),
    )
    op.create_index("ix_case_library_version_asset_version_id", "case_library_version_asset", ["version_id"])
    op.create_index("ix_case_library_version_asset_asset_id", "case_library_version_asset", ["asset_id"])
    op.create_index(
        "uq_case_library_version_archive",
        "case_library_version_asset",
        ["version_id"],
        unique=True,
        postgresql_where=sa.text("role = 'archive'"),
        sqlite_where=sa.text("role = 'archive'"),
    )

    op.create_table(
        "case_library_import",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("entry_id", sa.Uuid(), nullable=False),
        sa.Column("version_id", sa.Uuid(), nullable=False),
        sa.Column("importer_id", sa.Uuid(), nullable=True),
        sa.Column("project_id", sa.Uuid(), nullable=True),
        sa.Column("idempotency_key", sa.String(length=64), nullable=False),
        sa.Column("selection", sa.JSON(), nullable=False),
        sa.Column("selected_task_id", sa.Uuid(), nullable=True),
        sa.Column("result", sa.JSON(), nullable=True),
        sa.Column("created_time", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["entry_id"], ["case_library_entry.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["version_id"], ["case_library_version.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["importer_id"], ["user.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["project_id"], ["project.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("importer_id", "idempotency_key", name="uq_case_library_import_request"),
    )
    op.create_index("ix_case_library_import_entry_id", "case_library_import", ["entry_id"])
    op.create_index("ix_case_library_import_version_id", "case_library_import", ["version_id"])
    op.create_index("ix_case_library_import_importer_id", "case_library_import", ["importer_id"])
    op.create_index("ix_case_library_import_project_id", "case_library_import", ["project_id"])

    op.create_table(
        "case_library_event",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("entry_id", sa.Uuid(), nullable=False),
        sa.Column("version_id", sa.Uuid(), nullable=True),
        sa.Column("actor_id", sa.Uuid(), nullable=True),
        sa.Column("actor_name", sa.String(length=255), nullable=False),
        sa.Column("action", sa.String(length=32), nullable=False),
        sa.Column("from_status", sa.String(length=16), nullable=True),
        sa.Column("to_status", sa.String(length=16), nullable=True),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("details", sa.JSON(), nullable=True),
        sa.Column("created_time", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["entry_id"], ["case_library_entry.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["version_id"], ["case_library_version.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["actor_id"], ["user.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_case_library_event_entry_id", "case_library_event", ["entry_id"])
    op.create_index("ix_case_library_event_version_id", "case_library_event", ["version_id"])
    op.create_index("ix_case_library_event_entry_time", "case_library_event", ["entry_id", "created_time"])
    op.create_index("ix_case_library_event_version_time", "case_library_event", ["version_id", "created_time"])


def downgrade() -> None:
    """Remove only case library tables, leaving project data untouched."""
    op.drop_table("case_library_event")
    op.drop_table("case_library_import")
    op.drop_table("case_library_version_asset")
    op.drop_table("case_library_asset")
    op.drop_table("case_library_version_tag")
    op.drop_table("case_library_tag")
    op.drop_table("case_library_version_content")
    op.execute("ALTER TABLE case_library_entry DROP CONSTRAINT IF EXISTS fk_case_library_entry_current_version")
    op.drop_table("case_library_version")
    op.drop_table("case_library_entry")
