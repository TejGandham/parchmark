"""Note attachment business logic: upload, list, download and delete files attached to a note.

Ownership rule: every operation first passes the owned-note gate in
``notes_service``, so another user's note behaves exactly like one that does
not exist (404 ``Note not found``). An attachment is then looked up by id AND
note id, so an attachment of a different note is a 404 ``Attachment not found``.

Upload rules: the filename is reduced to its basename without control
characters; its extension must be in ``ALLOWED_TYPES``, and the stored content
type is the one mapped there (the client's content type is ignored). Files are
read in chunks and rejected as soon as they pass the size limit; a note holds
at most the per-note limit of files. Both limits come from
``app.attachment_settings`` and are read on every request.

Downloads are always served as ``Content-Disposition: attachment`` with
``nosniff``, never inline, so the browser does not render the content.
"""

import logging
from typing import Any
from urllib.parse import quote

from fastapi import HTTPException, UploadFile, status
from fastapi.responses import Response
from sqlalchemy import delete, func, select
from sqlalchemy.engine import Row
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import undefer

from app import attachment_settings
from app.models.models import User
from app.models.note_attachment import NoteAttachment
from app.schemas.attachment import AttachmentLimitsResponse, AttachmentResponse
from app.schemas.schemas import DeleteResponse
from app.services.notes_service import get_owned_note_or_404

logger = logging.getLogger(__name__)

MAX_FILENAME_LENGTH = 255
_BYTES_PER_MB = 1024 * 1024
_READ_CHUNK_BYTES = 64 * 1024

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

# Every column except data, for list and metadata queries.
_METADATA_COLUMNS = (
    NoteAttachment.id,
    NoteAttachment.note_id,
    NoteAttachment.filename,
    NoteAttachment.content_type,
    NoteAttachment.size_bytes,
    NoteAttachment.created_at,
)


def _bad_request(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)


def _attachment_not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attachment not found")


def _database_error(action: str, error: SQLAlchemyError) -> HTTPException:
    """Log a database failure and return the 500 to raise.

    Only the exception type and, when the driver gives one, the SQLSTATE are
    logged. The exception text is left out: for a failed INSERT it holds the
    statement's bound values (the filename and the start of the file bytes),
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
        raise _bad_request("Filename is required")
    if len(cleaned) > MAX_FILENAME_LENGTH:
        raise _bad_request("Filename is too long")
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
        maxFileBytes=attachment_settings.MAX_FILE_MB * _BYTES_PER_MB,
        maxFilesPerNote=attachment_settings.MAX_FILES_PER_NOTE,
    )


async def _read_capped(file: UploadFile) -> bytes:
    """Read the upload in chunks, stopping with a 413 as soon as it passes the size limit."""
    max_mb = attachment_settings.MAX_FILE_MB
    max_bytes = max_mb * _BYTES_PER_MB
    chunks: list[bytes] = []
    total = 0
    while chunk := await file.read(_READ_CHUNK_BYTES):
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE, detail=f"File is larger than {max_mb} MB"
            )
        chunks.append(chunk)
    if total == 0:
        raise _bad_request("File is empty")
    return b"".join(chunks)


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
        .filter(NoteAttachment.note_id == note_id)
        .order_by(NoteAttachment.created_at, NoteAttachment.id)
    )
    return [_to_response(row) for row in result.all()]


async def upload_attachment(db: AsyncSession, current_user: User, note_id: str, file: UploadFile) -> AttachmentResponse:
    """Store an uploaded file on the user's note.

    Checks run in this order: note ownership (404), filename (400), extension (415),
    per-note count (409), then the size cap while reading (413) and empty file (400).
    """
    await get_owned_note_or_404(db, current_user, note_id)
    filename = clean_filename(file.filename)
    content_type = content_type_for(filename)

    count = await db.scalar(select(func.count()).select_from(NoteAttachment).filter(NoteAttachment.note_id == note_id))
    max_files = attachment_settings.MAX_FILES_PER_NOTE
    if (count or 0) >= max_files:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"A note can have at most {max_files} attachments",
        )

    data = await _read_capped(file)
    attachment = NoteAttachment(
        note_id=note_id, filename=filename, content_type=content_type, size_bytes=len(data), data=data
    )
    try:
        db.add(attachment)
        await db.flush()
        # The flush returns id and created_at; build the response before commit expires them.
        response = _to_response(attachment)
        await db.commit()
    except SQLAlchemyError as e:
        await db.rollback()
        raise _database_error(f"store attachment on note {note_id}", e) from None
    return response


async def download_attachment(db: AsyncSession, current_user: User, note_id: str, attachment_id: int) -> Response:
    """Return the attachment's bytes as a download that browsers never render inline."""
    await get_owned_note_or_404(db, current_user, note_id)
    attachment = await db.scalar(
        select(NoteAttachment)
        .options(undefer(NoteAttachment.data))
        .filter(NoteAttachment.id == attachment_id, NoteAttachment.note_id == note_id)
    )
    if attachment is None:
        raise _attachment_not_found()
    # Content-Type goes in headers, not media_type, so no charset is appended to text types.
    return Response(
        content=attachment.data,
        headers={
            "Content-Type": attachment.content_type,
            "Content-Disposition": content_disposition(attachment.filename),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
        },
    )


async def delete_attachment(db: AsyncSession, current_user: User, note_id: str, attachment_id: int) -> DeleteResponse:
    """Delete one attachment of the user's note."""
    await get_owned_note_or_404(db, current_user, note_id)
    try:
        deleted_id = await db.scalar(
            delete(NoteAttachment)
            .where(NoteAttachment.id == attachment_id, NoteAttachment.note_id == note_id)
            .returning(NoteAttachment.id)
        )
        if deleted_id is None:
            await db.rollback()
            raise _attachment_not_found()
        await db.commit()
    except SQLAlchemyError as e:
        await db.rollback()
        raise _database_error(f"delete attachment {attachment_id}", e) from None
    return DeleteResponse(message="Attachment deleted successfully", deleted_id=str(deleted_id))
