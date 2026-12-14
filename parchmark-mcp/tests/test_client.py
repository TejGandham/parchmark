"""Tests for ParchMark API client."""

import base64
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path

import httpx
import pytest
import respx
from fastmcp.exceptions import ToolError
from httpx import Response

from parchmark_mcp.client import ParchMarkClient

TOKEN = "pmat_test-token"


@pytest.fixture
def client() -> ParchMarkClient:
    """Create test client."""
    return ParchMarkClient(base_url="https://api.example.com", token=TOKEN)


@pytest.mark.asyncio
async def test_sends_token_and_never_logs_in(client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """Every request carries the token as a bearer header and no auth endpoint is called."""
    list_route = respx_mock.get("https://api.example.com/notes/").mock(return_value=Response(200, json=[]))
    delete_route = respx_mock.delete("https://api.example.com/notes/note-123").mock(
        return_value=Response(200, json={"message": "Note deleted"})
    )

    await client.list_notes()
    await client.delete_note("note-123")

    # Only the two note requests went out: no login or refresh round-trip.
    assert respx_mock.calls.call_count == 2
    for route in (list_route, delete_route):
        assert route.calls.last.request.headers["Authorization"] == f"Bearer {TOKEN}"


@pytest.mark.asyncio
async def test_rejected_token_raises(client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """A 401 for an invalid or revoked token surfaces as a tool error."""
    from fastmcp.exceptions import ToolError

    respx_mock.get("https://api.example.com/notes/").mock(return_value=Response(401, json={"detail": "Unauthorized"}))
    with pytest.raises(ToolError, match="PARCHMARK_TOKEN"):
        await client.list_notes()


@pytest.mark.asyncio
async def test_list_notes(
    client: ParchMarkClient,
    respx_mock: respx.MockRouter,
) -> None:
    """Client lists notes successfully."""
    respx_mock.get("https://api.example.com/notes/").mock(
        return_value=Response(
            200,
            json=[
                {
                    "id": "note-1",
                    "title": "Note 1",
                    "content": "# Note 1",
                    "createdAt": "2026-01-28T10:00:00",
                    "updatedAt": "2026-01-28T10:00:00",
                }
            ],
        )
    )
    notes = await client.list_notes()
    assert len(notes) == 1
    assert notes[0].id == "note-1"


@pytest.mark.asyncio
async def test_get_note(
    client: ParchMarkClient,
    respx_mock: respx.MockRouter,
) -> None:
    """Client gets single note with content."""
    respx_mock.get("https://api.example.com/notes/note-123").mock(
        return_value=Response(
            200,
            json={
                "id": "note-123",
                "title": "Test Note",
                "content": "# Test Note\n\nBody",
                "createdAt": "2026-01-28T10:00:00",
                "updatedAt": "2026-01-28T10:00:00",
            },
        )
    )
    note = await client.get_note("note-123")
    assert note.id == "note-123"
    assert note.content == "# Test Note\n\nBody"


@pytest.mark.asyncio
async def test_create_note(
    client: ParchMarkClient,
    respx_mock: respx.MockRouter,
) -> None:
    """Client creates note without a title so the API extracts it from the H1."""
    create_route = respx_mock.post("https://api.example.com/notes/").mock(
        return_value=Response(
            200,
            json={
                "id": "note-new",
                "title": "New Note",
                "content": "# New Note\n\nContent",
                "createdAt": "2026-01-28T10:00:00",
                "updatedAt": "2026-01-28T10:00:00",
            },
        )
    )
    note = await client.create_note("# New Note\n\nContent")
    assert note.id == "note-new"
    assert note.title == "New Note"

    sent_body = json.loads(create_route.calls.last.request.content)
    assert sent_body == {"content": "# New Note\n\nContent"}


@pytest.mark.asyncio
async def test_delete_note(
    client: ParchMarkClient,
    respx_mock: respx.MockRouter,
) -> None:
    """Client deletes note successfully."""
    respx_mock.delete("https://api.example.com/notes/note-123").mock(
        return_value=Response(200, json={"message": "Note deleted"})
    )
    await client.delete_note("note-123")  # Should not raise


# The API builds share_url on its content origin, a different host from PARCHMARK_URL.
SHARE_URL = "https://artifacts.example.net/a/s3cr3t-slug"


def artifact_json(version: int = 1, visibility: str = "private") -> dict[str, object]:
    """An artifact as the API returns it."""
    return {
        "id": 7,
        "slug": "s3cr3t-slug",
        "share_url": SHARE_URL,
        "title": "Report",
        "visibility": visibility,
        "created_at": "2026-01-28T10:00:00",
        "current_version": {
            "id": 70 + version,
            "version": version,
            "content_type": "html",
            "created_at": "2026-01-28T10:00:00",
        },
    }


@pytest.fixture
def api_client() -> ParchMarkClient:
    """Client configured like production, with the API under /api."""
    return ParchMarkClient(base_url="https://notes.example.com/api/", token=TOKEN)


@pytest.mark.asyncio
async def test_publish_artifact(api_client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """Publishing posts title, content and type and relays the API's share_url as url."""
    route = respx_mock.post("https://notes.example.com/api/artifacts").mock(
        return_value=Response(201, json=artifact_json())
    )

    artifact = await api_client.publish_artifact("Report", "<h1>Hi</h1>", "html")

    assert json.loads(route.calls.last.request.content) == {
        "title": "Report",
        "content": "<h1>Hi</h1>",
        "content_type": "html",
    }
    assert artifact.id == 7
    assert artifact.title == "Report"
    assert artifact.version == 1
    assert artifact.url == SHARE_URL


@pytest.mark.asyncio
async def test_update_artifact(api_client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """Updating posts a new version and returns its number."""
    route = respx_mock.post("https://notes.example.com/api/artifacts/7/versions").mock(
        return_value=Response(201, json=artifact_json(version=2))
    )

    artifact = await api_client.update_artifact(7, "<h1>Hi again</h1>", "html")

    assert json.loads(route.calls.last.request.content) == {"content": "<h1>Hi again</h1>", "content_type": "html"}
    assert artifact.version == 2
    assert artifact.url == SHARE_URL


@pytest.mark.asyncio
async def test_list_and_get_artifacts(api_client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """Listing and getting relay each artifact's share_url as url."""
    respx_mock.get("https://notes.example.com/api/artifacts").mock(return_value=Response(200, json=[artifact_json()]))
    respx_mock.get("https://notes.example.com/api/artifacts/7").mock(return_value=Response(200, json=artifact_json()))

    listed = await api_client.list_artifacts()
    fetched = await api_client.get_artifact(7)

    assert [a.url for a in listed] == [SHARE_URL]
    assert fetched.url == SHARE_URL


@pytest.mark.asyncio
async def test_set_artifact_visibility(api_client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """Setting visibility posts the value and returns the updated artifact."""
    route = respx_mock.post("https://notes.example.com/api/artifacts/7/visibility").mock(
        return_value=Response(200, json=artifact_json(visibility="unlisted"))
    )

    artifact = await api_client.set_artifact_visibility(7, "unlisted")

    assert json.loads(route.calls.last.request.content) == {"visibility": "unlisted"}
    assert artifact.visibility == "unlisted"
    assert artifact.url == SHARE_URL


@pytest.mark.asyncio
async def test_private_artifact_still_carries_share_url(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter
) -> None:
    """A private artifact keeps its url alongside visibility private."""
    respx_mock.get("https://notes.example.com/api/artifacts/7").mock(
        return_value=Response(200, json=artifact_json(visibility="private"))
    )

    artifact = await api_client.get_artifact(7)

    assert artifact.visibility == "private"
    assert artifact.url == SHARE_URL


@pytest.mark.asyncio
async def test_missing_artifact_raises(api_client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """A 404 from an artifact endpoint names the artifact, not a note."""
    from fastmcp.exceptions import ToolError

    respx_mock.get("https://notes.example.com/api/artifacts/9").mock(return_value=Response(404))
    with pytest.raises(ToolError, match="Artifact not found"):
        await api_client.get_artifact(9)


# --- Attachments -------------------------------------------------------------

API = "https://notes.example.com/api"
UPLOADS = f"{API}/notes/n1/attachments/uploads"


def attachment_json(attachment_id: int = 7, filename: str = "report.pdf", size: int = 10) -> dict[str, object]:
    """An attachment as the list route returns it."""
    return {
        "id": attachment_id,
        "noteId": "n1",
        "filename": filename,
        "contentType": "application/pdf",
        "size": size,
        "createdAt": "2026-01-28T10:00:00",
    }


def created(upload_id: int = 7) -> Response:
    """The 201 answer to a tus creation request; Location already starts with /api."""
    return Response(
        201,
        headers={"Location": f"/api/notes/n1/attachments/uploads/{upload_id}", "Upload-Offset": "0"},
    )


def patched(offset: int) -> Response:
    """The 204 answer to a PATCH that reached ``offset``."""
    return Response(204, headers={"Upload-Offset": str(offset)})


def sent(route: respx.Route) -> list[httpx.Request]:
    """Every request a route received, in order."""
    calls: list[respx.models.Call] = list(route.calls)  # pyright: ignore[reportUnknownArgumentType]
    return [call.request for call in calls]


def patch_offsets(route: respx.Route) -> list[str]:
    """The Upload-Offset header of every PATCH a route received."""
    return [request.headers["Upload-Offset"] for request in sent(route)]


@pytest.fixture
def small_chunks(monkeypatch: pytest.MonkeyPatch) -> int:
    """Send 4 bytes per PATCH so a 10-byte file needs three."""
    import parchmark_mcp.client as client_module

    monkeypatch.setattr(client_module, "UPLOAD_CHUNK_BYTES", 4)
    return 4


def test_chunk_size_is_8_mib() -> None:
    """Uploads are sent 8 MiB per PATCH."""
    import parchmark_mcp.client as client_module

    assert client_module.UPLOAD_CHUNK_BYTES == 8 * 1024 * 1024


@pytest.mark.asyncio
async def test_list_attachments(api_client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """Listing maps the API's attachment fields."""
    route = respx_mock.get(f"{API}/notes/n1/attachments").mock(return_value=Response(200, json=[attachment_json()]))

    attachments = await api_client.list_attachments("n1")

    assert route.calls.last.request.headers["Authorization"] == f"Bearer {TOKEN}"
    assert [(a.id, a.noteId, a.filename, a.contentType, a.size) for a in attachments] == [
        (7, "n1", "report.pdf", "application/pdf", 10)
    ]


@pytest.mark.asyncio
async def test_delete_attachment(api_client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """Deleting calls DELETE on the attachment and accepts an empty answer."""
    route = respx_mock.delete(f"{API}/notes/n1/attachments/7").mock(return_value=Response(204))

    await api_client.delete_attachment("n1", 7)

    assert route.called


@pytest.mark.asyncio
async def test_missing_attachment_reports_server_detail(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter
) -> None:
    """A 404 from an attachment call carries the server's detail text."""
    from fastmcp.exceptions import ToolError

    respx_mock.delete(f"{API}/notes/n1/attachments/9").mock(
        return_value=Response(404, json={"detail": "Attachment not found"})
    )
    with pytest.raises(ToolError, match="Attachment not found"):
        await api_client.delete_attachment("n1", 9)


@pytest.mark.asyncio
async def test_attachment_error_without_detail_falls_back_to_status(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter
) -> None:
    """An error answer without a JSON detail names the status code."""
    from fastmcp.exceptions import ToolError

    respx_mock.get(f"{API}/notes/n1/attachments").mock(return_value=Response(502, text="Bad gateway"))
    with pytest.raises(ToolError, match="502"):
        await api_client.list_attachments("n1")


@pytest.mark.asyncio
async def test_attachment_401_keeps_token_message(api_client: ParchMarkClient, respx_mock: respx.MockRouter) -> None:
    """A 401 on an attachment call keeps the token message."""
    from fastmcp.exceptions import ToolError

    respx_mock.get(f"{API}/notes/n1/attachments").mock(return_value=Response(401, json={"detail": "Not authenticated"}))
    with pytest.raises(ToolError, match="PARCHMARK_TOKEN"):
        await api_client.list_attachments("n1")


@pytest.mark.asyncio
async def test_upload_sends_tus_requests_in_chunks(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path, small_chunks: int
) -> None:
    """Upload creates a tus upload, PATCHes the file in chunks at the server's offsets, and returns the attachment."""
    path = tmp_path / "résumé.pdf"
    path.write_bytes(b"0123456789")
    create = respx_mock.post(UPLOADS).mock(return_value=created())
    patch = respx_mock.patch(f"{UPLOADS}/7").mock(side_effect=[patched(4), patched(8), patched(10)])
    respx_mock.get(f"{API}/notes/n1/attachments").mock(
        return_value=Response(200, json=[attachment_json(3, "other.txt"), attachment_json(7, "résumé.pdf")])
    )

    attachment = await api_client.upload_attachment("n1", path)

    headers = create.calls.last.request.headers
    assert headers["Tus-Resumable"] == "1.0.0"
    assert headers["Upload-Length"] == "10"
    assert headers["Upload-Metadata"] == "filename " + base64.b64encode("résumé.pdf".encode()).decode()
    # The PATCH went to base_url + upload id, not base_url + Location (which would double /api).
    assert all(str(request.url) == f"{UPLOADS}/7" for request in sent(patch))
    assert patch_offsets(patch) == ["0", "4", "8"]
    assert [request.content for request in sent(patch)] == [b"0123", b"4567", b"89"]
    for request in sent(patch):
        assert request.headers["Tus-Resumable"] == "1.0.0"
        assert request.headers["Content-Type"] == "application/offset+octet-stream"
    assert attachment.id == 7
    assert attachment.filename == "résumé.pdf"


@pytest.mark.asyncio
async def test_upload_resumes_from_head_offset_after_failed_patch(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path, small_chunks: int
) -> None:
    """After a dropped PATCH and a 409 the client asks HEAD for the offset and continues from there."""
    path = tmp_path / "data.bin"
    path.write_bytes(b"0123456789")
    respx_mock.post(UPLOADS).mock(return_value=created())
    patch = respx_mock.patch(f"{UPLOADS}/7").mock(
        side_effect=[
            httpx.ReadError("connection dropped"),
            Response(409, json={"detail": "Upload-Offset does not match the upload"}),
            patched(6),
            patched(10),
        ]
    )
    # The dropped request stored 2 bytes; the second HEAD reports the same.
    head = respx_mock.head(f"{UPLOADS}/7").mock(return_value=Response(200, headers={"Upload-Offset": "2"}))
    delete = respx_mock.delete(f"{UPLOADS}/7").mock(return_value=Response(204))
    respx_mock.get(f"{API}/notes/n1/attachments").mock(return_value=Response(200, json=[attachment_json(7)]))

    attachment = await api_client.upload_attachment("n1", path)

    assert head.call_count == 2
    assert head.calls.last.request.headers["Tus-Resumable"] == "1.0.0"
    assert patch_offsets(patch) == ["0", "2", "2", "6"]
    assert sent(patch)[2].content == b"2345"
    assert not delete.called
    assert attachment.id == 7


@pytest.mark.asyncio
async def test_upload_gives_up_after_three_failures_and_deletes(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path, small_chunks: int
) -> None:
    """Three failed PATCHes in a row end the upload: it is deleted and a ToolError says why."""
    from fastmcp.exceptions import ToolError

    path = tmp_path / "data.bin"
    path.write_bytes(b"0123456789")
    respx_mock.post(UPLOADS).mock(return_value=created())
    patch = respx_mock.patch(f"{UPLOADS}/7").mock(side_effect=httpx.ReadError("connection dropped"))
    respx_mock.head(f"{UPLOADS}/7").mock(return_value=Response(200, headers={"Upload-Offset": "0"}))
    delete = respx_mock.delete(f"{UPLOADS}/7").mock(return_value=Response(204))

    with pytest.raises(ToolError, match="3"):
        await api_client.upload_attachment("n1", path)

    assert patch.call_count == 3
    assert delete.called
    assert delete.calls.last.request.headers["Tus-Resumable"] == "1.0.0"


@pytest.mark.asyncio
async def test_upload_failure_that_is_not_resumable_deletes_at_once(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """A PATCH refused with 413 is not retried; the upload is deleted and the detail reported."""
    from fastmcp.exceptions import ToolError

    path = tmp_path / "data.bin"
    path.write_bytes(b"0123456789")
    respx_mock.post(UPLOADS).mock(return_value=created())
    patch = respx_mock.patch(f"{UPLOADS}/7").mock(
        return_value=Response(413, json={"detail": "The request holds more bytes than the upload declared"})
    )
    delete = respx_mock.delete(f"{UPLOADS}/7").mock(return_value=Response(204))

    with pytest.raises(ToolError, match="more bytes than the upload declared"):
        await api_client.upload_attachment("n1", path)

    assert patch.call_count == 1
    assert delete.called


@pytest.mark.asyncio
async def test_upload_cleanup_failure_does_not_hide_the_cause(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """A DELETE that fails during cleanup is swallowed; the original reason is reported."""
    from fastmcp.exceptions import ToolError

    path = tmp_path / "data.bin"
    path.write_bytes(b"0123456789")
    respx_mock.post(UPLOADS).mock(return_value=created())
    respx_mock.patch(f"{UPLOADS}/7").mock(return_value=Response(404, json={"detail": "Upload not found"}))
    respx_mock.delete(f"{UPLOADS}/7").mock(side_effect=httpx.ConnectError("down"))

    with pytest.raises(ToolError, match="Upload not found"):
        await api_client.upload_attachment("n1", path)


@pytest.mark.parametrize(
    ("status", "detail"),
    [
        (413, "File is larger than 25 MB"),
        (415, "File type not allowed"),
        (409, "A note can have at most 20 attachments"),
        (404, "Note not found"),
    ],
)
@pytest.mark.asyncio
async def test_upload_refused_at_creation_reports_server_detail(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path, status: int, detail: str
) -> None:
    """When the server refuses to start an upload, its detail reaches the ToolError and nothing is PATCHed."""
    from fastmcp.exceptions import ToolError

    path = tmp_path / "data.bin"
    path.write_bytes(b"0123456789")
    respx_mock.post(UPLOADS).mock(return_value=Response(status, json={"detail": detail}))
    patch = respx_mock.patch(f"{UPLOADS}/7")

    with pytest.raises(ToolError, match=detail):
        await api_client.upload_attachment("n1", path)

    assert not patch.called


@pytest.mark.asyncio
async def test_download_streams_bytes_to_disk(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """Download writes the file's bytes to the destination and reports what it wrote."""
    destination = tmp_path / "report.pdf"
    route = respx_mock.get(f"{API}/notes/n1/attachments/7").mock(return_value=Response(200, content=b"%PDF-1.7"))

    result = await api_client.download_attachment("n1", 7, destination)

    assert route.calls.last.request.headers["Authorization"] == f"Bearer {TOKEN}"
    assert destination.read_bytes() == b"%PDF-1.7"
    assert result.attachment_id == 7
    assert result.filename == "report.pdf"
    assert result.size == 8
    assert result.path == str(destination)


@pytest.mark.asyncio
async def test_download_refuses_existing_file(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """An existing file at the destination is refused and left as it was."""
    from fastmcp.exceptions import ToolError

    destination = tmp_path / "report.pdf"
    destination.write_bytes(b"mine")
    respx_mock.get(f"{API}/notes/n1/attachments/7").mock(return_value=Response(200, content=b"theirs"))

    with pytest.raises(ToolError, match="already exists"):
        await api_client.download_attachment("n1", 7, destination)

    assert destination.read_bytes() == b"mine"


@pytest.mark.asyncio
async def test_download_refuses_symlink_at_destination(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """A symlink at the destination is not followed: the target outside stays untouched."""
    from fastmcp.exceptions import ToolError

    target = tmp_path / "target.txt"
    destination = tmp_path / "report.pdf"
    destination.symlink_to(target)
    respx_mock.get(f"{API}/notes/n1/attachments/7").mock(return_value=Response(200, content=b"theirs"))

    with pytest.raises(ToolError, match="already exists"):
        await api_client.download_attachment("n1", 7, destination)

    assert not target.exists()


@pytest.mark.asyncio
async def test_download_removes_partial_file_when_stream_fails(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """A stream that breaks after some bytes leaves no file behind."""
    from fastmcp.exceptions import ToolError

    class BrokenStream(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b"first part"
            raise httpx.ReadError("connection dropped")

    destination = tmp_path / "report.pdf"
    respx_mock.get(f"{API}/notes/n1/attachments/7").mock(return_value=Response(200, stream=BrokenStream()))

    with pytest.raises(ToolError, match="connection dropped"):
        await api_client.download_attachment("n1", 7, destination)

    assert not destination.exists()


@pytest.mark.asyncio
async def test_download_error_reports_detail_and_writes_nothing(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """A 404 on download carries the server's detail and creates no file."""
    from fastmcp.exceptions import ToolError

    destination = tmp_path / "report.pdf"
    respx_mock.get(f"{API}/notes/n1/attachments/9").mock(
        return_value=Response(404, json={"detail": "Attachment not found"})
    )

    with pytest.raises(ToolError, match="Attachment not found"):
        await api_client.download_attachment("n1", 9, destination)

    assert not destination.exists()


@pytest.mark.asyncio
async def test_upload_deletes_when_final_lookup_fails(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """If the attachment cannot be confirmed after the last byte, the upload is deleted and a ToolError raised."""
    from fastmcp.exceptions import ToolError

    path = tmp_path / "data.bin"
    path.write_bytes(b"0123456789")
    respx_mock.post(UPLOADS).mock(return_value=created())
    respx_mock.patch(f"{UPLOADS}/7").mock(return_value=patched(10))
    respx_mock.get(f"{API}/notes/n1/attachments").mock(side_effect=httpx.ConnectError("down"))
    delete = respx_mock.delete(f"{UPLOADS}/7").mock(return_value=Response(204))

    with pytest.raises(ToolError, match="down"):
        await api_client.upload_attachment("n1", path)

    assert delete.called


@pytest.mark.asyncio
async def test_upload_failed_head_ends_upload(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path
) -> None:
    """A HEAD that fails while resuming ends the upload: it is deleted and a ToolError raised."""
    from fastmcp.exceptions import ToolError

    path = tmp_path / "data.bin"
    path.write_bytes(b"0123456789")
    respx_mock.post(UPLOADS).mock(return_value=created())
    respx_mock.patch(f"{UPLOADS}/7").mock(side_effect=httpx.ReadError("connection dropped"))
    respx_mock.head(f"{UPLOADS}/7").mock(side_effect=httpx.ConnectError("head down"))
    delete = respx_mock.delete(f"{UPLOADS}/7").mock(return_value=Response(204))

    with pytest.raises(ToolError, match="head down"):
        await api_client.upload_attachment("n1", path)

    assert delete.called


@pytest.mark.asyncio
async def test_list_attachments_rejects_unexpected_shape(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter
) -> None:
    """A list answer that is not a list of attachments is reported, not passed on."""
    from fastmcp.exceptions import ToolError

    respx_mock.get(f"{API}/notes/n1/attachments").mock(return_value=Response(200, json={"id": 7}))
    with pytest.raises(ToolError, match="Unexpected response format"):
        await api_client.list_attachments("n1")


@pytest.mark.asyncio
async def test_upload_ends_when_an_accepted_patch_does_not_move_the_offset(
    api_client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path, small_chunks: int
) -> None:
    """A 204 that reports the offset it started from would repeat the same chunk without end."""
    path = tmp_path / "data.bin"
    path.write_bytes(b"0123456789")
    respx_mock.post(UPLOADS).mock(return_value=created())
    answers = iter([patched(0)] * 5)

    def stuck(_request: httpx.Request) -> Response:
        # Five identical answers are enough to show a loop; after them the mock stops it.
        return next(answers)

    patch = respx_mock.patch(f"{UPLOADS}/7").mock(side_effect=stuck)
    delete = respx_mock.delete(f"{UPLOADS}/7").mock(return_value=Response(204))

    with pytest.raises(ToolError, match="did not move"):
        await api_client.upload_attachment("n1", path)

    assert patch.call_count == 1
    assert delete.called


BAD_NOTE_IDS = ["../artifacts/3#", "a/b", "..", ".", "a?b=1", "a%2Fb", "", "a b", "n" * 51]


@pytest.mark.asyncio
@pytest.mark.parametrize("note_id", BAD_NOTE_IDS)
async def test_a_note_id_that_is_not_one_plain_path_segment_sends_nothing(
    client: ParchMarkClient, respx_mock: respx.MockRouter, tmp_path: Path, note_id: str
) -> None:
    """A note id goes into the request path; one that could change the route is refused before any request."""
    route = respx_mock.route().mock(return_value=Response(200, json={}))
    source = tmp_path / "a.txt"
    source.write_text("x")
    destination = tmp_path / "out.txt"
    calls: list[Callable[[], Awaitable[object]]] = [
        lambda: client.get_note(note_id),
        lambda: client.update_note(note_id, "# T"),
        lambda: client.delete_note(note_id),
        lambda: client.list_attachments(note_id),
        lambda: client.delete_attachment(note_id, 1),
        lambda: client.upload_attachment(note_id, source),
        lambda: client.download_attachment(note_id, 1, destination),
    ]

    for call in calls:
        with pytest.raises(ToolError, match="note_id"):
            await call()

    assert not route.called
    assert not destination.exists()


@pytest.mark.asyncio
async def test_a_note_id_of_letters_digits_dash_and_underscore_is_sent_as_it_is(
    client: ParchMarkClient, respx_mock: respx.MockRouter
) -> None:
    route = respx_mock.get("https://api.example.com/notes/Note_1-a/attachments").mock(
        return_value=Response(200, json=[])
    )

    assert await client.list_attachments("Note_1-a") == []
    assert route.called
