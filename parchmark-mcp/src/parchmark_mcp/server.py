"""FastMCP server for ParchMark notes and artifacts."""

import os

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError

from parchmark_mcp.client import ParchMarkClient
from parchmark_mcp.files import FILES_DIR_ENV, download_destination, files_dir, resolve_upload_path
from parchmark_mcp.models import (
    Artifact,
    ArtifactContentType,
    ArtifactsListResponse,
    ArtifactVisibility,
    Attachment,
    AttachmentsListResponse,
    DeleteResponse,
    DownloadedAttachment,
    Note,
    NotesListResponse,
)

mcp = FastMCP(
    "parchmark",
    instructions=(
        "Manage ParchMark notes - create, read, update, delete markdown notes. "
        "Publish HTML, Markdown or SVG artifacts. Each artifact tool returns url, the share link the API gives "
        "back (<content origin>/a/<slug>); it opens for others only after set_artifact_visibility makes the "
        "artifact unlisted. Attach files to notes, then list, download and delete them; upload and download "
        f"work only inside the local folder {FILES_DIR_ENV} names."
    ),
)

_client: ParchMarkClient | None = None


def get_client() -> ParchMarkClient:
    """Get singleton client instance."""
    global _client
    if _client is None:
        base_url = os.environ.get("PARCHMARK_URL")
        token = os.environ.get("PARCHMARK_TOKEN")

        if not base_url or not token:
            raise ToolError("Missing environment variables: PARCHMARK_URL, PARCHMARK_TOKEN")

        _client = ParchMarkClient(base_url=base_url, token=token)
    return _client


@mcp.tool()
async def list_notes() -> NotesListResponse:
    """List all notes for the authenticated user.

    Returns note metadata (id, title, timestamps) without content.
    Use get_note to retrieve full content for a specific note.
    """
    client = get_client()
    notes = await client.list_notes()
    return NotesListResponse(notes=notes, count=len(notes))


@mcp.tool()
async def get_note(note_id: str) -> Note:
    """Get a specific note by ID with full content.

    Args:
        note_id: The unique identifier of the note (e.g., "note-1234567890")
    """
    client = get_client()
    return await client.get_note(note_id)


@mcp.tool()
async def create_note(content: str) -> Note:
    """Create a new note with markdown content.

    The note title is automatically extracted from the first H1 heading.
    A ```mermaid code fence in the Markdown is drawn as a diagram in the app's read view.

    Args:
        content: Markdown content for the note (should start with # Title)
    """
    client = get_client()
    return await client.create_note(content)


@mcp.tool()
async def update_note(note_id: str, content: str) -> Note:
    """Update an existing note's content.

    The note title is automatically re-extracted from the first H1 heading.
    A ```mermaid code fence in the Markdown is drawn as a diagram in the app's read view.

    Args:
        note_id: The unique identifier of the note to update
        content: New markdown content for the note
    """
    client = get_client()
    return await client.update_note(note_id, content)


@mcp.tool()
async def delete_note(note_id: str) -> DeleteResponse:
    """Delete a note by ID.

    Args:
        note_id: The unique identifier of the note to delete
    """
    client = get_client()
    await client.delete_note(note_id)
    return DeleteResponse(success=True, message=f"Note {note_id} deleted")


@mcp.tool()
async def publish_artifact(title: str, content: str, content_type: ArtifactContentType) -> Artifact:
    """Publish a self-contained HTML, Markdown or SVG document as a new artifact.

    The artifact starts private (only its owner can see it) at version 1.
    Its url opens for others only after set_artifact_visibility makes it unlisted.
    In a Markdown artifact, a ```mermaid code fence is drawn as a diagram in the app's artifact
    viewer. The share url serves Markdown as plain text, so the diagram is not drawn there.

    Args:
        title: Display title of the artifact
        content: Raw document content
        content_type: Kind of document: html, markdown or svg

    Returns the artifact id, title, version, content_type, visibility and url, the share link
    the API returns (<content origin>/a/<slug>).
    """
    client = get_client()
    return await client.publish_artifact(title, content, content_type)


@mcp.tool()
async def update_artifact(artifact_id: int, content: str, content_type: ArtifactContentType) -> Artifact:
    """Publish a new version of an existing artifact and make it the current one.

    Earlier versions are kept unchanged; the url stays the same.
    In a Markdown artifact, a ```mermaid code fence is drawn as a diagram in the app's artifact
    viewer. The share url serves Markdown as plain text, so the diagram is not drawn there.

    Args:
        artifact_id: The identifier of the artifact to update
        content: Raw document content of the new version
        content_type: Kind of document: html, markdown or svg

    Returns the artifact id, title, new version, content_type, visibility and url, the share
    link the API returns (<content origin>/a/<slug>).
    """
    client = get_client()
    return await client.update_artifact(artifact_id, content, content_type)


@mcp.tool()
async def list_artifacts() -> ArtifactsListResponse:
    """List all artifacts of the authenticated user, newest first.

    Each entry has the artifact id, title, current version, content_type, visibility and url,
    the share link the API returns (<content origin>/a/<slug>).
    """
    client = get_client()
    artifacts = await client.list_artifacts()
    return ArtifactsListResponse(artifacts=artifacts, count=len(artifacts))


@mcp.tool()
async def get_artifact(artifact_id: int) -> Artifact:
    """Get one artifact by ID.

    Args:
        artifact_id: The identifier of the artifact

    Returns the artifact id, title, current version, content_type, visibility and url, the
    share link the API returns (<content origin>/a/<slug>).
    """
    client = get_client()
    return await client.get_artifact(artifact_id)


@mcp.tool()
async def set_artifact_visibility(artifact_id: int, visibility: ArtifactVisibility) -> Artifact:
    """Set who can open an artifact.

    Args:
        artifact_id: The identifier of the artifact
        visibility: "private" (only the owner) or "unlisted" (anyone with the url); nothing else
            is accepted

    Returns the artifact id, title, current version, content_type, visibility and url, the
    share link the API returns (<content origin>/a/<slug>).
    """
    client = get_client()
    return await client.set_artifact_visibility(artifact_id, visibility)


@mcp.tool()
async def list_attachments(note_id: str) -> AttachmentsListResponse:
    """List the files attached to a note.

    Each entry has the attachment id, noteId, filename, contentType, size in bytes and createdAt.

    Args:
        note_id: The unique identifier of the note
    """
    client = get_client()
    attachments = await client.list_attachments(note_id)
    return AttachmentsListResponse(attachments=attachments, count=len(attachments))


@mcp.tool()
async def upload_attachment(note_id: str, file_path: str) -> Attachment:
    """Attach a local file to a note.

    Works only inside the local folder set by the PARCHMARK_FILES_DIR environment variable; without
    it, this tool refuses. The file must be a regular file in that folder once symlinks are followed.
    The server accepts only certain file types and a limited file size and number of files per note;
    when it refuses, the error gives its reason.

    Args:
        note_id: The unique identifier of the note
        file_path: Path of the file, relative to PARCHMARK_FILES_DIR, or an absolute path inside it

    Returns the attachment as list_attachments shows it.
    """
    path = resolve_upload_path(file_path)
    client = get_client()
    return await client.upload_attachment(note_id, path)


@mcp.tool()
async def download_attachment(note_id: str, attachment_id: int, file_name: str | None = None) -> DownloadedAttachment:
    """Save an attachment of a note as a local file.

    Works only inside the local folder set by the PARCHMARK_FILES_DIR environment variable; without
    it, this tool refuses. The file is written directly in that folder and download never overwrites
    an existing file: if the name is taken, the download is refused.

    Args:
        note_id: The unique identifier of the note
        attachment_id: The identifier of the attachment, from list_attachments
        file_name: Name to save the file under; any folder part is dropped. Defaults to the
            attachment's filename.

    Returns the attachment id, the filename written, its size in bytes and the absolute path.
    """
    files_dir()
    client = get_client()
    if file_name is None:
        attachments = await client.list_attachments(note_id)
        match = next((a for a in attachments if a.id == attachment_id), None)
        if match is None:
            raise ToolError(f"Attachment {attachment_id} not found on note {note_id}")
        file_name = match.filename
    destination = download_destination(file_name)
    return await client.download_attachment(note_id, attachment_id, destination)


@mcp.tool()
async def delete_attachment(note_id: str, attachment_id: int) -> DeleteResponse:
    """Delete an attachment of a note.

    Args:
        note_id: The unique identifier of the note
        attachment_id: The identifier of the attachment, from list_attachments
    """
    client = get_client()
    await client.delete_attachment(note_id, attachment_id)
    return DeleteResponse(success=True, message=f"Attachment {attachment_id} deleted from note {note_id}")


def main() -> None:
    """Entry point for the MCP server."""
    mcp.run()


if __name__ == "__main__":
    main()
