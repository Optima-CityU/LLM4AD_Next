"""Track imported evolution snapshots and retry-safe receipts."""

import sqlalchemy as sa
from alembic import op

revision = "e77bc4dd6102"
down_revision = "c7b50e8e2f31"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """Preserve existing tasks as local versions."""
    op.add_column("task", sa.Column("archive_origin", sa.JSON(), nullable=True))
    op.create_table(
        "evolution_import_receipt",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("user.id", ondelete="CASCADE"), nullable=False),
        sa.Column("task_id", sa.Uuid(), sa.ForeignKey("task.id", ondelete="CASCADE"), nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("response", sa.JSON(), nullable=False),
    )
    op.create_index("ix_evolution_import_receipt_task_id", "evolution_import_receipt", ["task_id"])


def downgrade() -> None:
    """Discard provenance only, preserving imported tasks and their inputs."""
    op.drop_table("evolution_import_receipt")
    op.drop_column("task", "archive_origin")
