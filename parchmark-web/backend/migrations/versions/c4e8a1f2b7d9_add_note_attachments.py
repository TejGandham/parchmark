"""add note attachments

Revision ID: c4e8a1f2b7d9
Revises: 7dc2de38f032
Create Date: 2026-12-11 12:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c4e8a1f2b7d9"
down_revision: str | Sequence[str] | None = "7dc2de38f032"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "note_attachments"
_CHUNK_TABLE = "note_attachment_chunks"


def _table_exists(inspector, table_name: str) -> bool:
    return table_name in inspector.get_table_names()


def upgrade() -> None:
    """Create note_attachments and note_attachment_chunks, brownfield-tolerant.

    Fresh DB: notes does not exist yet, so app startup's create_all produces
    both tables alongside it. Post-create_all DB: both tables already exist, so
    this is a no-op. Brownfield at 7dc2de38f032: create both tables.
    """
    conn = op.get_bind()
    inspector = sa.inspect(conn)
    if not _table_exists(inspector, "notes"):
        return

    if not _table_exists(inspector, _TABLE):
        op.create_table(
            _TABLE,
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("note_id", sa.String(length=50), nullable=False),
            sa.Column("filename", sa.String(length=255), nullable=False),
            sa.Column("content_type", sa.String(length=127), nullable=False),
            sa.Column("size_bytes", sa.BigInteger(), nullable=False),
            sa.Column("received_bytes", sa.BigInteger(), server_default="0", nullable=False),
            sa.Column("upload_metadata", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
            sa.CheckConstraint("size_bytes > 0", name="note_attachments_size_positive"),
            sa.CheckConstraint(
                "received_bytes >= 0 AND received_bytes <= size_bytes", name="note_attachments_received_within_size"
            ),
            sa.ForeignKeyConstraint(["note_id"], ["notes.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index(op.f("ix_note_attachments_note_id"), _TABLE, ["note_id"], unique=False)

    if not _table_exists(inspector, _CHUNK_TABLE):
        op.create_table(
            _CHUNK_TABLE,
            sa.Column("attachment_id", sa.Integer(), autoincrement=False, nullable=False),
            sa.Column("seq", sa.Integer(), autoincrement=False, nullable=False),
            sa.Column("data", sa.LargeBinary(), nullable=False),
            sa.ForeignKeyConstraint(["attachment_id"], ["note_attachments.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("attachment_id", "seq"),
        )


def downgrade() -> None:
    """Drop both tables, brownfield-tolerant. Deletes every stored attachment."""
    conn = op.get_bind()
    inspector = sa.inspect(conn)
    for table in (_CHUNK_TABLE, _TABLE):
        if _table_exists(inspector, table):
            op.drop_table(table)
