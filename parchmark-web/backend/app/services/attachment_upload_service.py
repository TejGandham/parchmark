"""Resumable uploads of note attachments, in the terms of the tus 1.0 protocol.

An upload starts as a ``NoteAttachment`` row that declares the file's name and
size and has received no bytes. Each request that carries bytes appends them at
the upload's current offset. When the last byte arrives the row is an attachment
and ``app.services.attachment_service`` lists and serves it. The HTTP side of the
protocol (headers and status codes) is in ``app.routers.attachment_uploads``.

Memory: the request body is read as a stream and written as ``CHUNK_BYTES``
rows, each committed as soon as it is full. The process therefore holds about
one chunk per upload in flight, whatever the file's size.

Resuming: every stored chunk advances ``received_bytes`` in the same
transaction, so the offset the client reads after a broken connection is exactly
what is stored. The bytes that arrived before the break are kept.

Racing requests: a chunk is stored only if ``received_bytes`` still has the value
the request started from. Of two requests that carry bytes for the same offset,
the one whose chunk reaches the database second stores nothing and is refused
with 409.

Abandoned uploads: an unfinished upload expires ``UPLOAD_LIFETIME`` after it
started. It then answers 404 and no longer counts towards its note's limit.
``sweep_expired_uploads`` deletes it: removing an upload takes time in
proportion to the bytes stored for it, so no request does that work.

Ownership follows ``attachment_service``: every operation first passes the
owned-note gate, then looks the upload up by id AND note id.
"""

import asyncio
import base64
import binascii
import logging
import re
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import ColumnElement, delete, func, insert, or_, select, update
from sqlalchemy.engine import Row
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import ClientDisconnect

from app import attachment_settings
from app.models.models import User
from app.models.note_attachment import NoteAttachment, NoteAttachmentChunk
from app.services.attachment_service import (
    BYTES_PER_MB,
    IS_COMPLETE,
    bad_request,
    can_be_an_id,
    clean_filename,
    content_type_for,
    database_error,
)
from app.services.notes_service import get_owned_note_or_404

logger = logging.getLogger(__name__)

# Bytes per stored chunk row, and so the memory one upload in flight needs.
CHUNK_BYTES = 1024 * 1024
UPLOAD_LIFETIME = timedelta(hours=24)
# How often the sweep looks for expired uploads, and so how long one can outlive its expiry.
EXPIRED_UPLOAD_SWEEP_SECONDS = 15 * 60.0
MAX_METADATA_LENGTH = 4096
# A 64-bit size or offset has at most this many digits. A longer run of digits is not a number
# this server can use, and far longer ones cannot be converted at all.
MAX_NUMBER_DIGITS = 19

_BASE64_VALUE = re.compile(r"[A-Za-z0-9+/]*={0,2}")
_STATE_COLUMNS = (
    NoteAttachment.id,
    NoteAttachment.size_bytes,
    NoteAttachment.received_bytes,
    NoteAttachment.upload_metadata,
    NoteAttachment.created_at,
)


@dataclass(frozen=True)
class UploadState:
    """What the protocol reports about one upload."""

    id: int
    offset: int
    length: int
    metadata: str | None
    # When the upload stops being resumable; None once every byte has arrived.
    expires_at: datetime | None


def _upload_not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Upload not found")


def _offset_conflict() -> HTTPException:
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Upload-Offset does not match the upload")


def _too_many_bytes() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_413_CONTENT_TOO_LARGE, detail="The request holds more bytes than the upload declared"
    )


def _invalid_metadata() -> HTTPException:
    return bad_request("Upload-Metadata is not valid")


def whole_number(raw: str | None, header: str) -> int:
    """Return a header value that must be a non-negative whole number.

    Raises:
        HTTPException: 400 if the header is missing, is anything but ASCII digits,
            or has more than ``MAX_NUMBER_DIGITS`` of them.
    """
    if raw is None or not raw.isascii() or not raw.isdigit() or len(raw) > MAX_NUMBER_DIGITS:
        raise bad_request(f"{header} must be a whole number")
    return int(raw)


def parse_metadata(header: str | None) -> dict[str, bytes]:
    """Return the decoded key-value pairs of an Upload-Metadata header.

    The header is comma-separated pairs of a key and a Base64 value, separated
    by a space. A key may stand alone, which gives it an empty value.

    Raises:
        HTTPException: 400 if the header is too long, a key is empty or repeated,
            or a value is not Base64.
    """
    if not header:
        return {}
    if len(header) > MAX_METADATA_LENGTH:
        raise bad_request("Upload-Metadata is too long")
    if not header.isascii():
        raise _invalid_metadata()
    pairs: dict[str, bytes] = {}
    for pair in header.split(","):
        key, _, value = pair.strip().partition(" ")
        if not key or key in pairs or not _BASE64_VALUE.fullmatch(value):
            raise _invalid_metadata()
        try:
            pairs[key] = base64.b64decode(value, validate=True)
        except binascii.Error:
            raise _invalid_metadata() from None
    return pairs


def _is_resumable() -> ColumnElement[bool]:
    """True for a finished file, and for an unfinished upload that has not expired."""
    return or_(IS_COMPLETE, NoteAttachment.created_at > func.now() - UPLOAD_LIFETIME)


def _state(row: Row[Any]) -> UploadState:
    complete = row.received_bytes == row.size_bytes
    return UploadState(
        id=row.id,
        offset=row.received_bytes,
        length=row.size_bytes,
        metadata=row.upload_metadata,
        expires_at=None if complete else row.created_at + UPLOAD_LIFETIME,
    )


async def _load(db: AsyncSession, note_id: str, upload_id: int) -> UploadState:
    if not can_be_an_id(upload_id):
        raise _upload_not_found()
    result = await db.execute(
        select(*_STATE_COLUMNS).filter(
            NoteAttachment.id == upload_id, NoteAttachment.note_id == note_id, _is_resumable()
        )
    )
    row = result.one_or_none()
    if row is None:
        raise _upload_not_found()
    return _state(row)


async def create_upload(
    db: AsyncSession,
    current_user: User,
    note_id: str,
    upload_length: str | None,
    defer_length: str | None,
    metadata: str | None,
) -> UploadState:
    """Start an upload on the user's note. No file bytes are involved yet.

    Checks run in this order: note ownership (404), the declared length (400),
    the metadata and filename (400), the extension (415), an empty file (400),
    the size cap (413), then the per-note count (409). The count includes
    uploads still in progress and leaves out expired ones.
    """
    await get_owned_note_or_404(db, current_user, note_id)
    if defer_length is not None:
        raise bad_request("Upload-Defer-Length is not supported")
    if upload_length is None:
        raise bad_request("Upload-Length is required")
    size = whole_number(upload_length, "Upload-Length")

    try:
        raw_filename = parse_metadata(metadata).get("filename", b"").decode("utf-8")
    except UnicodeDecodeError:
        raise _invalid_metadata() from None
    filename = clean_filename(raw_filename)
    content_type = content_type_for(filename)

    if size == 0:
        raise bad_request("File is empty")
    max_mb = attachment_settings.MAX_FILE_MB
    if size > max_mb * BYTES_PER_MB:
        raise HTTPException(status_code=status.HTTP_413_CONTENT_TOO_LARGE, detail=f"File is larger than {max_mb} MB")

    try:
        count = await db.scalar(
            select(func.count()).select_from(NoteAttachment).filter(NoteAttachment.note_id == note_id, _is_resumable())
        )
        max_files = attachment_settings.MAX_FILES_PER_NOTE
        if (count or 0) >= max_files:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A note can have at most {max_files} attachments",
            )

        result = await db.execute(
            insert(NoteAttachment)
            .values(
                note_id=note_id,
                filename=filename,
                content_type=content_type,
                size_bytes=size,
                upload_metadata=metadata or None,
            )
            .returning(*_STATE_COLUMNS)
        )
        state = _state(result.one())
        await db.commit()
    except SQLAlchemyError as e:
        await db.rollback()
        raise database_error(f"start an upload on note {note_id}", e) from None
    return state


async def upload_state(db: AsyncSession, current_user: User, note_id: str, upload_id: int) -> UploadState:
    """Return how far the upload has come."""
    await get_owned_note_or_404(db, current_user, note_id)
    return await _load(db, note_id, upload_id)


async def _store_chunk(db: AsyncSession, upload_id: int, seq: int, expected_offset: int, data: bytes) -> None:
    """Store one chunk and advance the offset, or refuse with 409 if the offset has moved."""
    try:
        advanced = await db.execute(
            update(NoteAttachment)
            .where(NoteAttachment.id == upload_id, NoteAttachment.received_bytes == expected_offset)
            .values(received_bytes=expected_offset + len(data))
            .returning(NoteAttachment.id)
        )
        if advanced.one_or_none() is None:
            await db.rollback()
            raise _offset_conflict()
        await db.execute(insert(NoteAttachmentChunk).values(attachment_id=upload_id, seq=seq, data=data))
        await db.commit()
    except SQLAlchemyError as e:
        await db.rollback()
        raise database_error(f"store a chunk of upload {upload_id}", e) from None


async def append_to_upload(
    db: AsyncSession,
    current_user: User,
    note_id: str,
    upload_id: int,
    offset: int,
    body: AsyncIterator[bytes],
    content_length: int | None = None,
) -> UploadState:
    """Append the request body to the upload, starting at ``offset``.

    ``offset`` must be the upload's current offset (409 otherwise). The body may
    stop anywhere short of the declared length; one that goes past it is a 413.
    ``content_length``, when the request states it, lets that 413 come before
    any byte is read. A body cut off by a dropped connection is stored as far
    as it came.
    """
    await get_owned_note_or_404(db, current_user, note_id)
    upload = await _load(db, note_id, upload_id)
    if offset != upload.offset:
        raise _offset_conflict()
    remaining = upload.length - offset
    if content_length is not None and content_length > remaining:
        raise _too_many_bytes()
    last_seq = await db.scalar(
        select(func.max(NoteAttachmentChunk.seq)).filter(NoteAttachmentChunk.attachment_id == upload_id)
    )
    seq = 0 if last_seq is None else last_seq + 1
    # Nothing is pending. End the transaction so no connection is held while the body arrives.
    await db.commit()

    chunk_bytes = CHUNK_BYTES
    buffer = bytearray()
    stored = 0
    try:
        async for piece in body:
            if stored + len(buffer) + len(piece) > remaining:
                raise _too_many_bytes()
            buffer += piece
            while len(buffer) >= chunk_bytes:
                await _store_chunk(db, upload_id, seq, offset + stored, bytes(buffer[:chunk_bytes]))
                del buffer[:chunk_bytes]
                seq += 1
                stored += chunk_bytes
    except ClientDisconnect:
        logger.info("Upload %s: the connection dropped after %s bytes of this request", upload_id, stored + len(buffer))
    if buffer:
        await _store_chunk(db, upload_id, seq, offset + stored, bytes(buffer))
        stored += len(buffer)

    new_offset = offset + stored
    return replace(upload, offset=new_offset, expires_at=None if new_offset == upload.length else upload.expires_at)


async def terminate_upload(db: AsyncSession, current_user: User, note_id: str, upload_id: int) -> None:
    """Delete the upload and the bytes stored for it, finished or not."""
    await get_owned_note_or_404(db, current_user, note_id)
    if not can_be_an_id(upload_id):
        raise _upload_not_found()
    try:
        deleted_id = await db.scalar(
            delete(NoteAttachment)
            .where(NoteAttachment.id == upload_id, NoteAttachment.note_id == note_id)
            .returning(NoteAttachment.id)
        )
        if deleted_id is None:
            await db.rollback()
            raise _upload_not_found()
        await db.commit()
    except SQLAlchemyError as e:
        await db.rollback()
        raise database_error(f"delete upload {upload_id}", e) from None


async def remove_expired_uploads(session_factory: Callable[[], AsyncSession]) -> int:
    """Delete every unfinished upload that has expired, with the bytes stored for it. Returns how many.

    Each upload goes in a transaction of its own, because a delete takes time
    in proportion to the bytes stored. An upload whose row another worker has
    locked is left to that worker, so two sweeps never wait for each other.
    """
    next_expired = (
        select(NoteAttachment.id)
        .where(~IS_COMPLETE, NoteAttachment.created_at <= func.now() - UPLOAD_LIFETIME)
        .limit(1)
        .with_for_update(skip_locked=True)
        .scalar_subquery()
    )
    removed = 0
    while True:
        async with session_factory() as session:
            deleted_id = await session.scalar(
                delete(NoteAttachment).where(NoteAttachment.id == next_expired).returning(NoteAttachment.id)
            )
            await session.commit()
        if deleted_id is None:
            return removed
        removed += 1


async def sweep_expired_uploads(
    session_factory: Callable[[], AsyncSession], every_seconds: float = EXPIRED_UPLOAD_SWEEP_SECONDS
) -> None:
    """Remove expired uploads every ``every_seconds``, until the task is cancelled.

    The application runs this for as long as it is up. A round that fails is
    logged and the next one runs as planned: a database that is away for a
    while must not end the sweep.
    """
    while True:
        await asyncio.sleep(every_seconds)
        try:
            removed = await remove_expired_uploads(session_factory)
        except Exception:
            logger.exception("Could not remove expired uploads")
        else:
            if removed:
                logger.info("Removed %s expired uploads", removed)
