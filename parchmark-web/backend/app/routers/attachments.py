"""
Note attachment routes for ParchMark backend API.

These routes (mounted under /api) let the signed-in user upload files to their
own notes, list them, download them and delete them. Another user's note is a
404, exactly like a missing one.

The business logic lives in ``app.services.attachment_service``.
"""

from fastapi import APIRouter, Depends, File, UploadFile, status
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import get_current_user
from app.database.database import get_async_db
from app.models.models import User
from app.schemas.attachment import AttachmentResponse
from app.schemas.schemas import DeleteResponse
from app.services import attachment_service

router = APIRouter(prefix="/notes/{note_id}/attachments", tags=["attachments"])


@router.get("", response_model=list[AttachmentResponse])
async def list_attachments(
    note_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> list[AttachmentResponse]:
    """List the note's attachments, oldest first. The file contents are not included."""
    return await attachment_service.list_attachments(db, current_user, note_id)


@router.post("", response_model=AttachmentResponse, status_code=status.HTTP_201_CREATED)
async def upload_attachment(
    note_id: str,
    file: UploadFile = File(..., description="The file to attach (multipart field 'file')"),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> AttachmentResponse:
    """Attach a file (at most 10 MB, an allowed type, up to 20 per note) to the note."""
    return await attachment_service.upload_attachment(db, current_user, note_id, file)


@router.get(
    "/{attachment_id}",
    response_class=Response,
    responses={200: {"content": {"application/octet-stream": {}}, "description": "The file, as a download"}},
)
async def download_attachment(
    note_id: str,
    attachment_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> Response:
    """Download an attachment. It is always sent as an attachment, never shown inline."""
    return await attachment_service.download_attachment(db, current_user, note_id, attachment_id)


@router.delete("/{attachment_id}", response_model=DeleteResponse)
async def delete_attachment(
    note_id: str,
    attachment_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> DeleteResponse:
    """Delete one attachment of the note."""
    return await attachment_service.delete_attachment(db, current_user, note_id, attachment_id)
