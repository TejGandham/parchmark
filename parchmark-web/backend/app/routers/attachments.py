"""
Note attachment routes for ParchMark backend API.

These routes (mounted under /api) let the signed-in user list the files
attached to their own notes, download them and delete them. Another user's note
is a 404, exactly like a missing one. ``limits_router`` serves the size and
count limits in force, so a client can check a file before it uploads it. Files
are uploaded through ``app.routers.attachment_uploads``.

The business logic lives in ``app.services.attachment_service``.
"""

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.auth.dependencies import get_current_user
from app.database.database import get_async_db, get_async_session_factory
from app.models.models import User
from app.schemas.attachment import AttachmentLimitsResponse, AttachmentResponse
from app.schemas.schemas import DeleteResponse
from app.services import attachment_service

router = APIRouter(prefix="/notes/{note_id}/attachments", tags=["attachments"])
limits_router = APIRouter(prefix="/attachments", tags=["attachments"])


@limits_router.get("/limits", response_model=AttachmentLimitsResponse)
async def attachment_limits(_current_user: User = Depends(get_current_user)) -> AttachmentLimitsResponse:
    """Return the largest file size and the most files per note this server accepts."""
    return attachment_service.limits()


@router.get("", response_model=list[AttachmentResponse])
async def list_attachments(
    note_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> list[AttachmentResponse]:
    """List the note's attachments, oldest first. The file contents are not included."""
    return await attachment_service.list_attachments(db, current_user, note_id)


@router.get(
    "/{attachment_id}",
    response_class=StreamingResponse,
    responses={200: {"content": {"application/octet-stream": {}}, "description": "The file, as a download"}},
)
async def download_attachment(
    note_id: str,
    attachment_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
    session_factory: async_sessionmaker[AsyncSession] = Depends(get_async_session_factory),
) -> StreamingResponse:
    """Download an attachment. It is always sent as an attachment, never shown inline."""
    return await attachment_service.download_attachment(db, session_factory, current_user, note_id, attachment_id)


@router.delete("/{attachment_id}", response_model=DeleteResponse)
async def delete_attachment(
    note_id: str,
    attachment_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> DeleteResponse:
    """Delete one attachment of the note."""
    return await attachment_service.delete_attachment(db, current_user, note_id, attachment_id)
