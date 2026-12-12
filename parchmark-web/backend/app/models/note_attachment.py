"""
Note attachment models.

``NoteAttachment`` is one file of a note: its name, type and size, and how many
of its bytes have arrived. The file is an attachment once ``received_bytes``
equals ``size_bytes``; until then the row is an upload in progress. The bytes
live in ``NoteAttachmentChunk`` rows, in order of ``seq``, so that no query has
to read a whole file at once.

There is no ORM relationship between the two tables or to ``Note``: the
database-side ON DELETE CASCADE removes the chunks with their attachment, and a
note's attachments when the note (or, through the user -> notes ORM cascade, the
account) is deleted.
"""

from datetime import datetime

from sqlalchemy import BigInteger, CheckConstraint, DateTime, ForeignKey, Integer, LargeBinary, String, Text
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.sql import func

from app.database.database import Base


class NoteAttachment(Base):
    """A file attached to one note, or an upload of one that is still in progress."""

    __tablename__ = "note_attachments"
    __table_args__ = (
        CheckConstraint("size_bytes > 0", name="note_attachments_size_positive"),
        CheckConstraint(
            "received_bytes >= 0 AND received_bytes <= size_bytes", name="note_attachments_received_within_size"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    note_id: Mapped[str] = mapped_column(
        String(50), ForeignKey("notes.id", ondelete="CASCADE"), nullable=False, index=True
    )
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    content_type: Mapped[str] = mapped_column(String(127), nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    received_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="0")
    # The Upload-Metadata header the client sent when it started the upload, kept to report it back.
    upload_metadata: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class NoteAttachmentChunk(Base):
    """One consecutive piece of an attachment's bytes."""

    __tablename__ = "note_attachment_chunks"

    attachment_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("note_attachments.id", ondelete="CASCADE"), primary_key=True, autoincrement=False
    )
    seq: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    data: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
