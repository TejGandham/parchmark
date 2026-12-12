"""
Note attachment model.

A file uploaded to a note, stored in the database as bytes. The ``data``
column is deferred so listing and metadata queries never read the file
contents; the download path undefers it explicitly. There is no ORM
relationship to ``Note``: the database-side ON DELETE CASCADE removes a note's
attachments when the note (or, through the user -> notes ORM cascade, the
account) is deleted.
"""

from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Integer, LargeBinary, String
from sqlalchemy.orm import Mapped, deferred, mapped_column
from sqlalchemy.sql import func

from app.database.database import Base


class NoteAttachment(Base):
    """A file attached to one note."""

    __tablename__ = "note_attachments"
    __table_args__ = (CheckConstraint("size_bytes > 0", name="note_attachments_size_positive"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    note_id: Mapped[str] = mapped_column(
        String(50), ForeignKey("notes.id", ondelete="CASCADE"), nullable=False, index=True
    )
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    content_type: Mapped[str] = mapped_column(String(127), nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    data: Mapped[bytes] = deferred(mapped_column(LargeBinary, nullable=False))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
