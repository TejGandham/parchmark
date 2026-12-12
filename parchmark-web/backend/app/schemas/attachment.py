"""Pydantic schemas for note attachment responses."""

from pydantic import BaseModel, Field


class AttachmentResponse(BaseModel):
    """Metadata of one note attachment. The file contents are served only by the download route."""

    id: int = Field(..., description="Attachment identifier")
    noteId: str = Field(..., description="ID of the note the file is attached to")
    filename: str = Field(..., description="Sanitized original filename")
    contentType: str = Field(..., description="Content type derived from the filename extension")
    size: int = Field(..., description="File size in bytes")
    createdAt: str = Field(..., description="ISO timestamp when the file was uploaded")
