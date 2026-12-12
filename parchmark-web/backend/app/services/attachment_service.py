"""Note attachment business logic: list, download and delete the files attached to a note.

A file reaches a note through the resumable upload in
``app.services.attachment_upload_service``, which stores its bytes as
``NoteAttachmentChunk`` rows. This module sees a file only once every byte has
arrived; an upload still in progress is not an attachment.

Ownership rule: every operation first passes the owned-note gate in
``notes_service``, so another user's note behaves exactly like one that does
not exist (404 ``Note not found``). An attachment is then looked up by id AND
note id, so an attachment of a different note is a 404 ``Attachment not found``.

File rules, applied when an upload starts: the filename is reduced to its
basename without control characters; its extension must be in
``ALLOWED_TYPES``, and the stored content type is the one mapped there (what the
client says about the type is ignored). The size and per-note limits come from
``app.attachment_settings`` and are read on every request.

Downloads are streamed one chunk row at a time, and are always served as
``Content-Disposition: attachment`` with ``nosniff``, never inline, so the
browser does not render the content.
"""

import logging
from collections.abc import AsyncIterator
from typing import Any
from urllib.parse import quote

from fastapi import HTTPException, status
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, select
from sqlalchemy.engine import Row
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app import attachment_settings
from app.models.models import User
from app.models.note_attachment import NoteAttachment, NoteAttachmentChunk
from app.schemas.attachment import AttachmentLimitsResponse, AttachmentResponse
from app.schemas.schemas import DeleteResponse
from app.services.notes_service import get_owned_note_or_404

logger = logging.getLogger(__name__)

MAX_FILENAME_LENGTH = 255
BYTES_PER_MB = 1024 * 1024
# The largest id the integer primary key holds.
MAX_ID = 2**31 - 1

ALLOWED_TYPES: dict[str, str] = {
    "pdf": "application/pdf",
    "doc": "application/msword",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls": "application/vnd.ms-excel",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt": "application/vnd.ms-powerpoint",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "odt": "application/vnd.oasis.opendocument.text",
    "ods": "application/vnd.oasis.opendocument.spreadsheet",
    "odp": "application/vnd.oasis.opendocument.presentation",
    "rtf": "application/rtf",
    "txt": "text/plain",
    "md": "text/markdown",
    "csv": "text/csv",
    "zip": "application/zip",
    "7z": "application/x-7z-compressed",
    "tar": "application/x-tar",
    "gz": "application/gzip",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
}

# What the list and the download need to know about a file.
_METADATA_COLUMNS = (
    NoteAttachment.id,
    NoteAttachment.note_id,
    NoteAttachment.filename,
    NoteAttachment.content_type,
    NoteAttachment.size_bytes,
    NoteAttachment.created_at,
)


# True for a file whose bytes have all arrived.
IS_COMPLETE = NoteAttachment.received_bytes == NoteAttachment.size_bytes


def bad_request(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)


def _attachment_not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found")


def database_error(action: str, error: SQLAlchemyError) -> HTTPException:
    """Log a database failure and return the 500 to raise.

    Only the exception type and, when the driver gives one, the SQLSTATE are
    logged. The exception text is left out: for a failed INSERT it holds the
    statement's bound values (the filename, or the start of a chunk's bytes),
    and a constraint violation can echo the whole failing row.
    """
    sqlstate = getattr(getattr(error, "orig", None), "sqlstate", None)
    summary = type(error).__name__ + (f" (SQLSTATE {sqlstate})" if sqlstate else "")
    logger.error("Failed to %s: %s", action, summary)
    return HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Database error")


def clean_filename(raw: str | None) -> str:
    """Return the basename of ``raw`` without control characters or surrounding whitespace.

    Raises:
        HTTPException: 400 if nothing is left or the result is longer than 255 characters.
    """
    basename = (raw or "").replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = "".join(ch for ch in basename if ord(ch) >= 32 and ord(ch) != 127).strip()
    if not cleaned:
        raise bad_request("Filename is required")
    if len(cleaned) > MAX_FILENAME_LENGTH:
        raise bad_request("Filename is too long")
    return cleaned


def content_type_for(filename: str) -> str:
    """Return the fixed content type for the filename's extension (text after the last dot, any case).

    Raises:
        HTTPException: 415 if the filename has no extension or the extension is not allowed.
    """
    _, dot, extension = filename.rpartition(".")
    content_type = ALLOWED_TYPES.get(extension.lower()) if dot else None
    if content_type is None:
        raise HTTPException(status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail="File type not allowed")
    return content_type


def content_disposition(filename: str) -> str:
    """Build an attachment Content-Disposition with a quoted ASCII fallback and an RFC 5987 UTF-8 name."""
    fallback = "".join("_" if ord(ch) > 126 or ch in '"\\' else ch for ch in filename)
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename, safe='')}"


def limits() -> AttachmentLimitsResponse:
    """Return the attachment limits now in force, for clients that check a file before uploading it."""
    return AttachmentLimitsResponse(
        maxFileBytes=attachment_settings.MAX_FILE_MB * BYTES_PER_MB,
        maxFilesPerNote=attachment_settings.MAX_FILES_PER_NOTE,
    )


def _to_response(attachment: NoteAttachment | Row[Any]) -> AttachmentResponse:
    """Convert an attachment, or a row of its metadata columns, to the response schema."""
    return AttachmentResponse(
        id=attachment.id,
        noteId=attachment.note_id,
        filename=attachment.filename,
        contentType=attachment.content_type,
        size=attachment.size_bytes,
        createdAt=attachment.created_at.isoformat(),
    )


async def list_attachments(db: AsyncSession, current_user: User, note_id: str) -> list[AttachmentResponse]:
    """Return the metadata of a note's attachments, oldest first."""
    await get_owned_note_or_404(db, current_user, note_id)
    result = await db.execute(
        select(*_METADATA_COLUMNS)
        .filter(NoteAttachment.note_id == note_id, IS_COMPLETE)
        .order_by(NoteAttachment.created_at, NoteAttachment.id)
    )
    return [_to_response(row) for row in result.all()]


async def _stream_chunks(session_factory: async_sessionmaker[AsyncSession], attachment_id: int) -> AsyncIterator[bytes]:
    """Yield the attachment's bytes one chunk row at a time.

    Each row is read in a session of its own, so no database connection is held
    while the client takes its time over the bytes already sent. A file deleted
    part-way through ends the stream early, which the client sees as a failed
    download because fewer bytes arrive than Content-Length announced.
    """
    seq = 0
    while True:
        async with session_factory() as session:
            data = await session.scalar(
                select(NoteAttachmentChunk.data).filter(
                    NoteAttachmentChunk.attachment_id == attachment_id, NoteAttachmentChunk.seq == seq
                )
            )
        if data is None:
            return
        yield data
        seq += 1


def can_be_an_id(value: int) -> bool:
    """Whether the integer primary key can hold `value`.

    A number outside that range in a URL names no row, and the database driver refuses to send it.
    """
    return -MAX_ID - 1 <= value <= MAX_ID


async def download_attachment(
    db: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession],
    current_user: User,
    note_id: str,
    attachment_id: int,
) -> StreamingResponse:
    """Return the attachment as a streamed download that browsers never render inline."""
    await get_owned_note_or_404(db, current_user, note_id)
    if not can_be_an_id(attachment_id):
        raise _attachment_not_found()
    result = await db.execute(
        select(*_METADATA_COLUMNS).filter(
            NoteAttachment.id == attachment_id, NoteAttachment.note_id == note_id, IS_COMPLETE
        )
    )
    attachment = result.one_or_none()
    if attachment is None:
        raise _attachment_not_found()
    # The client sets the pace of the response, and this session stays open
    # until the last byte is out: end its transaction now, so its connection
    # goes back to the pool. Each chunk is read through a session of its own.
    await db.commit()
    # Content-Type goes in headers, not media_type, so no charset is appended to text types.
    return StreamingResponse(
        _stream_chunks(session_factory, attachment.id),
        headers={
            "Content-Type": attachment.content_type,
            "Content-Length": str(attachment.size_bytes),
            "Content-Disposition": content_disposition(attachment.filename),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
        },
    )


async def delete_attachment(db: AsyncSession, current_user: User, note_id: str, attachment_id: int) -> DeleteResponse:
    """Delete one attachment of the user's note."""
    await get_owned_note_or_404(db, current_user, note_id)
    if not can_be_an_id(attachment_id):
        raise _attachment_not_found()
    try:
        deleted_id = await db.scalar(
            delete(NoteAttachment)
            .where(NoteAttachment.id == attachment_id, NoteAttachment.note_id == note_id, IS_COMPLETE)
            .returning(NoteAttachment.id)
        )
        if deleted_id is None:
            await db.rollback()
            raise _attachment_not_found()
        await db.commit()
    except SQLAlchemyError as e:
        await db.rollback()
        raise database_error(f"delete attachment {attachment_id}", e) from None
    return DeleteResponse(message="Attachment deleted successfully", deleted_id=str(deleted_id))
