"""ParchMark API client authenticated with a personal API token."""

import base64
import contextlib
import re
from pathlib import Path
from typing import BinaryIO

import httpx
from fastmcp.exceptions import ToolError
from pydantic import TypeAdapter, ValidationError

from parchmark_mcp.models import (
    Artifact,
    ArtifactContentType,
    ArtifactRecord,
    ArtifactVisibility,
    Attachment,
    DownloadedAttachment,
    Note,
    NoteSummary,
)

AUTH_FAILED = "Authentication failed - check that PARCHMARK_TOKEN is valid and not revoked"

# Bytes sent per tus PATCH request.
UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024
# Failed PATCH attempts in a row after which an upload is given up and deleted.
UPLOAD_MAX_ATTEMPTS = 3

_ATTACHMENT_LIST = TypeAdapter(list[Attachment])

TUS_HEADERS = {"Tus-Resumable": "1.0.0"}
TUS_PATCH_CONTENT_TYPE = "application/offset+octet-stream"

_NOTE_ID = re.compile(r"[A-Za-z0-9_-]{1,50}")


def _note_segment(note_id: str) -> str:
    """Return the note id for use as one segment of a request path, or refuse it.

    A note id is text from the caller that goes into the path. Only letters, digits, "-" and "_"
    pass, so it cannot hold a separator, a dot segment or an escape that a proxy decodes, and
    cannot send the request, with the token, to another route.
    """
    if not _NOTE_ID.fullmatch(note_id):
        raise ToolError("note_id may hold only letters, digits, '-' and '_', at most 50 characters")
    return note_id


def _api_error(response: httpx.Response) -> ToolError:
    """Turn an error answer from an attachment route into a ToolError carrying the server's detail."""
    if response.status_code == 401:
        return ToolError(AUTH_FAILED)
    try:
        detail = response.json().get("detail")
    except (ValueError, AttributeError):
        detail = None
    if isinstance(detail, str) and detail:
        return ToolError(detail)
    return ToolError(f"API error: {response.status_code}")


def _upload_offset(response: httpx.Response) -> int:
    raw = response.headers.get("Upload-Offset", "")
    if not raw.isdigit():
        raise ToolError(f"Upload answer has no valid Upload-Offset: {raw!r}")
    return int(raw)


class ParchMarkClient:
    """Client for ParchMark REST API that sends a personal API token on every request."""

    def __init__(self, base_url: str, token: str):
        self.base_url = base_url.rstrip("/")
        self._http = httpx.AsyncClient(timeout=30.0, headers={"Authorization": f"Bearer {token}"})

    async def _request(
        self,
        method: str,
        path: str,
        json_data: dict[str, str] | None = None,
        not_found: str = "Note not found",
    ) -> dict[str, str | int | list[dict[str, str]]] | list[dict[str, str]]:
        """Make authenticated request with error handling."""
        response = await self._http.request(
            method,
            f"{self.base_url}{path}",
            json=json_data,
        )

        if response.status_code == 401:
            raise ToolError(AUTH_FAILED)
        if response.status_code == 404:
            raise ToolError(not_found)
        if response.status_code >= 400:
            raise ToolError(f"API error: {response.status_code}")

        return response.json()

    async def list_notes(self) -> list[NoteSummary]:
        """Get all notes (without content in response model)."""
        data = await self._request("GET", "/notes/")
        if not isinstance(data, list):
            raise ToolError("Unexpected response format")
        return [NoteSummary.model_validate(note) for note in data]

    async def get_note(self, note_id: str) -> Note:
        """Get a specific note with content."""
        data = await self._request("GET", f"/notes/{_note_segment(note_id)}")
        if isinstance(data, list):
            raise ToolError("Unexpected response format")
        return Note.model_validate(data)

    async def create_note(self, content: str) -> Note:
        """Create a new note. Title is omitted so the API extracts it from the first H1."""
        data = await self._request(
            "POST",
            "/notes/",
            json_data={"content": content},
        )
        if isinstance(data, list):
            raise ToolError("Unexpected response format")
        return Note.model_validate(data)

    async def update_note(self, note_id: str, content: str) -> Note:
        """Update a note's content."""
        data = await self._request(
            "PUT",
            f"/notes/{_note_segment(note_id)}",
            json_data={"content": content},
        )
        if isinstance(data, list):
            raise ToolError("Unexpected response format")
        return Note.model_validate(data)

    async def delete_note(self, note_id: str) -> None:
        """Delete a note."""
        await self._request("DELETE", f"/notes/{_note_segment(note_id)}")

    async def _artifact_request(self, method: str, path: str, json_data: dict[str, str] | None = None) -> Artifact:
        """Call an artifact endpoint that returns one artifact."""
        data = await self._request(method, path, json_data=json_data, not_found="Artifact not found")
        if isinstance(data, list):
            raise ToolError("Unexpected response format")
        return self._to_artifact(ArtifactRecord.model_validate(data))

    @staticmethod
    def _to_artifact(record: ArtifactRecord) -> Artifact:
        """Flatten the API record; url is the API's share_url, never built here."""
        return Artifact(
            id=record.id,
            title=record.title,
            version=record.current_version.version,
            content_type=record.current_version.content_type,
            visibility=record.visibility,
            url=record.share_url,
        )

    async def publish_artifact(self, title: str, content: str, content_type: ArtifactContentType) -> Artifact:
        """Publish a new artifact; the content becomes version 1."""
        return await self._artifact_request(
            "POST",
            "/artifacts",
            json_data={"title": title, "content": content, "content_type": content_type},
        )

    async def update_artifact(self, artifact_id: int, content: str, content_type: ArtifactContentType) -> Artifact:
        """Publish the next version of an artifact and make it current."""
        return await self._artifact_request(
            "POST",
            f"/artifacts/{artifact_id}/versions",
            json_data={"content": content, "content_type": content_type},
        )

    async def list_artifacts(self) -> list[Artifact]:
        """List the user's artifacts, newest first."""
        data = await self._request("GET", "/artifacts")
        if not isinstance(data, list):
            raise ToolError("Unexpected response format")
        return [self._to_artifact(ArtifactRecord.model_validate(item)) for item in data]

    async def get_artifact(self, artifact_id: int) -> Artifact:
        """Get one of the user's artifacts with its current version."""
        return await self._artifact_request("GET", f"/artifacts/{artifact_id}")

    async def set_artifact_visibility(self, artifact_id: int, visibility: ArtifactVisibility) -> Artifact:
        """Make an artifact private or unlisted."""
        return await self._artifact_request(
            "POST",
            f"/artifacts/{artifact_id}/visibility",
            json_data={"visibility": visibility},
        )

    async def _send(
        self,
        method: str,
        path: str,
        headers: dict[str, str] | None = None,
        content: bytes | None = None,
    ) -> httpx.Response:
        """Make a request and return the raw response; an error answer raises a ToolError with its detail."""
        response = await self._http.request(method, f"{self.base_url}{path}", headers=headers, content=content)
        if response.status_code >= 400:
            raise _api_error(response)
        return response

    async def list_attachments(self, note_id: str) -> list[Attachment]:
        """List the files attached to a note."""
        response = await self._send("GET", f"/notes/{_note_segment(note_id)}/attachments")
        try:
            return _ATTACHMENT_LIST.validate_json(response.content)
        except ValidationError:
            raise ToolError("Unexpected response format") from None

    async def delete_attachment(self, note_id: str, attachment_id: int) -> None:
        """Delete one attachment of a note."""
        await self._send("DELETE", f"/notes/{_note_segment(note_id)}/attachments/{attachment_id}")

    async def upload_attachment(self, note_id: str, path: Path) -> Attachment:
        """Upload a local file with the tus protocol, in chunks read from one open file handle.

        A PATCH that fails in transit or with 409 is resumed from the offset HEAD
        reports; after UPLOAD_MAX_ATTEMPTS failures in a row, or any other error,
        the upload is deleted so it no longer counts towards the note's file limit.
        """
        uploads = f"/notes/{_note_segment(note_id)}/attachments/uploads"
        try:
            handle = path.open("rb")
        except OSError as error:
            raise ToolError(f"Cannot read {path}: {error}") from error
        with handle:
            size = handle.seek(0, 2)
            name = base64.b64encode(path.name.encode()).decode()
            created = await self._send(
                "POST",
                uploads,
                headers={**TUS_HEADERS, "Upload-Length": str(size), "Upload-Metadata": f"filename {name}"},
            )
            # Location is a path that already starts with /api; only its last segment is used.
            upload_id = created.headers.get("Location", "").rstrip("/").rpartition("/")[2]
            if not upload_id.isdigit():
                raise ToolError(f"Upload answer has no usable Location: {created.headers.get('Location')!r}")
            upload_path = f"{uploads}/{upload_id}"
            try:
                await self._send_upload(upload_path, handle, size)
                for attachment in await self.list_attachments(note_id):
                    if attachment.id == int(upload_id):
                        return attachment
                raise ToolError(f"Upload {upload_id} finished but is not in the note's attachments")
            except Exception as error:
                await self._delete_upload_quietly(upload_path)
                if isinstance(error, ToolError):
                    raise
                raise ToolError(f"Upload of {path.name} failed: {error}") from error

    async def _send_upload(self, upload_path: str, handle: BinaryIO, size: int) -> None:
        """PATCH the file from the upload's current offset to its end, resuming after a failed request."""
        offset = 0
        failures = 0
        while offset < size:
            handle.seek(offset)
            chunk = handle.read(UPLOAD_CHUNK_BYTES)
            if not chunk:
                raise ToolError(f"The file ended at byte {offset} of {size}; it changed during the upload")
            try:
                response = await self._http.request(
                    "PATCH",
                    f"{self.base_url}{upload_path}",
                    headers={**TUS_HEADERS, "Content-Type": TUS_PATCH_CONTENT_TYPE, "Upload-Offset": str(offset)},
                    content=chunk,
                )
            except httpx.TransportError as error:
                reason = str(error) or type(error).__name__
            else:
                if response.status_code == 204:
                    accepted = _upload_offset(response)
                    if accepted <= offset:
                        raise ToolError(f"The upload did not move past byte {offset} although the server accepted it")
                    offset = accepted
                    failures = 0
                    continue
                if response.status_code != 409:
                    raise _api_error(response)
                reason = str(_api_error(response))
            failures += 1
            if failures >= UPLOAD_MAX_ATTEMPTS:
                raise ToolError(f"Upload gave up after {failures} failed attempts in a row: {reason}")
            offset = _upload_offset(await self._send("HEAD", upload_path, headers=TUS_HEADERS))

    async def _delete_upload_quietly(self, upload_path: str) -> None:
        """Delete an unfinished upload; a failure here must not hide why the upload failed."""
        with contextlib.suppress(httpx.HTTPError):
            await self._http.request("DELETE", f"{self.base_url}{upload_path}", headers=TUS_HEADERS)

    async def download_attachment(self, note_id: str, attachment_id: int, destination: Path) -> DownloadedAttachment:
        """Stream an attachment to ``destination``, which must not exist yet; a partial file is removed."""
        url = f"{self.base_url}/notes/{_note_segment(note_id)}/attachments/{attachment_id}"
        try:
            async with self._http.stream("GET", url) as response:
                if response.status_code >= 400:
                    await response.aread()
                    raise _api_error(response)
                try:
                    # Exclusive create: an existing file or a symlink at this name is refused, never followed.
                    handle = destination.open("xb")
                except FileExistsError:
                    raise ToolError(f"{destination} already exists; download never overwrites a file") from None
                size = 0
                try:
                    with handle:
                        async for chunk in response.aiter_bytes():
                            handle.write(chunk)
                            size += len(chunk)
                except BaseException:
                    destination.unlink(missing_ok=True)
                    raise
        except (httpx.HTTPError, OSError) as error:
            raise ToolError(f"Download of attachment {attachment_id} failed: {error}") from error
        return DownloadedAttachment(
            attachment_id=attachment_id, filename=destination.name, size=size, path=str(destination)
        )
