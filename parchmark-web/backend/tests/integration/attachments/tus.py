"""The client side of a tus 1.0 upload, for the attachment tests."""

import base64

from fastapi import status
from fastapi.testclient import TestClient
from httpx import Response

TUS = {"Tus-Resumable": "1.0.0"}
PATCH_TYPE = "application/offset+octet-stream"


def uploads_url(note_id: str, upload_id: int | str | None = None) -> str:
    base = f"/api/notes/{note_id}/attachments/uploads"
    return base if upload_id is None else f"{base}/{upload_id}"


def filename_metadata(filename: str) -> str:
    """The Upload-Metadata value that names the file."""
    return "filename " + base64.b64encode(filename.encode()).decode()


def create(client: TestClient, headers: dict[str, str], note_id: str, filename: str, length: int) -> Response:
    """Ask for a new upload of ``length`` bytes."""
    return client.post(
        uploads_url(note_id),
        headers={**headers, **TUS, "Upload-Length": str(length), "Upload-Metadata": filename_metadata(filename)},
    )


def patch(client: TestClient, headers: dict[str, str], url: str, offset: int, data: bytes) -> Response:
    """Send ``data`` to the upload at ``url``, starting at ``offset``."""
    return client.patch(
        url,
        headers={**headers, **TUS, "Content-Type": PATCH_TYPE, "Upload-Offset": str(offset)},
        content=data,
    )


def upload(client: TestClient, headers: dict[str, str], note_id: str, filename: str, data: bytes) -> Response:
    """Create an upload and send the whole file. Returns the first response that is not a success, or the last one."""
    created = create(client, headers, note_id, filename, len(data))
    if created.status_code != status.HTTP_201_CREATED:
        return created
    return patch(client, headers, created.headers["location"], 0, data)


def upload_id_of(url: str) -> int:
    return int(url.rsplit("/", 1)[1])
