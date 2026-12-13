"""
Integration tests for the resumable upload routes under /api/notes/{note_id}/attachments/uploads.

The routes speak tus 1.0 (core protocol plus the creation, expiration and
termination extensions). Covers creation and its checks, the offset report,
appending in one request and in parts, storage in bounded chunk rows, an upload
cut off mid-request, two requests racing for the same offset, expiry of
unfinished uploads and the sweep that removes them, termination, the method override header, authentication
and cross-user isolation.
"""

import asyncio
import logging
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime

import anyio
import pytest
from fastapi import HTTPException, status
from fastapi.testclient import TestClient
from sqlalchemy import select, text
from sqlalchemy.engine import Engine
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from starlette.requests import ClientDisconnect

from app import attachment_settings
from app.models.models import Note, User
from tests.integration.attachments import tus

NOTE_ID = "test-note-1"
MB = 1024 * 1024
DATA = bytes(range(256)) * 10  # 2560 bytes
SMALL_CHUNK = 1000


def _attachments_url(note_id: str = NOTE_ID, attachment_id: int | None = None) -> str:
    base = f"/api/notes/{note_id}/attachments"
    return base if attachment_id is None else f"{base}/{attachment_id}"


def _created(client: TestClient, headers: dict[str, str], filename: str = "report.pdf", length: int = len(DATA)) -> str:
    """Create an upload and return its URL."""
    response = tus.create(client, headers, NOTE_ID, filename, length)
    assert response.status_code == status.HTTP_201_CREATED, response.text
    return response.headers["location"]


def _offset(client: TestClient, headers: dict[str, str], url: str) -> int:
    response = client.head(url, headers={**headers, **tus.TUS})
    assert response.status_code == status.HTTP_200_OK, response.status_code
    return int(response.headers["upload-offset"])


def _row_count(engine: Engine, table: str = "note_attachments") -> int:
    with engine.connect() as conn:
        return conn.execute(text(f"SELECT count(*) FROM {table}")).scalar_one()


def _chunk_lengths(engine: Engine, upload_id: int) -> list[int]:
    with engine.connect() as conn:
        rows = conn.execute(
            text("SELECT length(data) FROM note_attachment_chunks WHERE attachment_id = :id ORDER BY seq"),
            {"id": upload_id},
        )
        return [row[0] for row in rows]


def _received(engine: Engine, upload_id: int) -> int:
    with engine.connect() as conn:
        return conn.execute(
            text("SELECT received_bytes FROM note_attachments WHERE id = :id"), {"id": upload_id}
        ).scalar_one()


def _age_upload(engine: Engine, upload_id: int, hours: int) -> None:
    """Move the upload's start time ``hours`` into the past."""
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE note_attachments SET created_at = now() - make_interval(hours => :hours) WHERE id = :id"),
            {"hours": hours, "id": upload_id},
        )


def _age(engine: Engine, url: str, hours: int) -> None:
    _age_upload(engine, tus.upload_id_of(url), hours)


def _filenames(engine: Engine) -> list[str]:
    with engine.connect() as conn:
        return list(conn.execute(text("SELECT filename FROM note_attachments ORDER BY id")).scalars())


@pytest.fixture
def small_chunks(monkeypatch: pytest.MonkeyPatch) -> int:
    """Store uploads in chunk rows of 1000 bytes, so a small file spans several rows."""
    from app.services import attachment_upload_service

    monkeypatch.setattr(attachment_upload_service, "CHUNK_BYTES", SMALL_CHUNK)
    return SMALL_CHUNK


class TestOptions:
    def test_options_announces_the_protocol_without_credentials(self, client: TestClient, monkeypatch):
        monkeypatch.setattr(attachment_settings, "MAX_FILE_MB", 25)

        response = client.options(tus.uploads_url(NOTE_ID))

        assert response.status_code == status.HTTP_204_NO_CONTENT
        assert response.headers["tus-version"] == "1.0.0"
        assert response.headers["tus-extension"] == "creation,expiration,termination"
        assert response.headers["tus-max-size"] == str(25 * MB)


class TestCreation:
    def test_creation_answers_with_the_upload_url_and_its_expiry(
        self, client: TestClient, auth_headers, sample_note, test_db_engine
    ):
        response = tus.create(client, auth_headers, NOTE_ID, "report.pdf", len(DATA))

        assert response.status_code == status.HTTP_201_CREATED
        assert response.content == b""
        assert response.headers["tus-resumable"] == "1.0.0"
        location = response.headers["location"]
        assert location == tus.uploads_url(NOTE_ID, tus.upload_id_of(location))
        expires = parsedate_to_datetime(response.headers["upload-expires"])
        assert timedelta(hours=23, minutes=55) < expires - datetime.now(UTC) <= timedelta(hours=24)
        assert _row_count(test_db_engine) == 1

    @pytest.mark.parametrize("version", [None, "0.2.2", "2.0.0"])
    def test_a_request_without_the_supported_protocol_version_is_412(
        self, client: TestClient, auth_headers, sample_note, test_db_engine, version: str | None
    ):
        headers = {**auth_headers, "Upload-Length": "5", "Upload-Metadata": tus.filename_metadata("a.txt")}
        if version is not None:
            headers["Tus-Resumable"] = version

        response = client.post(tus.uploads_url(NOTE_ID), headers=headers)

        assert response.status_code == status.HTTP_412_PRECONDITION_FAILED
        assert response.headers["tus-version"] == "1.0.0"
        assert _row_count(test_db_engine) == 0

    @pytest.mark.parametrize(
        ("length_headers", "detail"),
        [
            ({}, "Upload-Length is required"),
            ({"Upload-Length": "ten"}, "Upload-Length must be a whole number"),
            ({"Upload-Length": "-5"}, "Upload-Length must be a whole number"),
            ({"Upload-Length": "1.5"}, "Upload-Length must be a whole number"),
            ({"Upload-Length": "9" * 5000}, "Upload-Length must be a whole number"),
            ({"Upload-Defer-Length": "1"}, "Upload-Defer-Length is not supported"),
            ({"Upload-Length": "0"}, "File is empty"),
        ],
    )
    def test_an_unusable_length_is_400(
        self, client: TestClient, auth_headers, sample_note, test_db_engine, length_headers: dict[str, str], detail: str
    ):
        headers = {**auth_headers, **tus.TUS, "Upload-Metadata": tus.filename_metadata("a.txt"), **length_headers}

        response = client.post(tus.uploads_url(NOTE_ID), headers=headers)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json()["detail"] == detail
        assert response.headers["tus-resumable"] == "1.0.0"
        assert _row_count(test_db_engine) == 0

    @pytest.mark.parametrize(
        ("metadata", "detail"),
        [
            (None, "Filename is required"),
            ("filetype dGV4dC9wbGFpbg==", "Filename is required"),
            ("filename", "Filename is required"),
            ("filename not*base64", "Upload-Metadata is not valid"),
            ("filename YS50eHQ=,filename Yi50eHQ=", "Upload-Metadata is not valid"),
            ("filename YS50eHQ= extra", "Upload-Metadata is not valid"),
            ("filename //8=", "Upload-Metadata is not valid"),
            (",", "Upload-Metadata is not valid"),
        ],
    )
    def test_unusable_metadata_is_400(
        self, client: TestClient, auth_headers, sample_note, metadata: str | None, detail: str
    ):
        headers = {**auth_headers, **tus.TUS, "Upload-Length": "5"}
        if metadata is not None:
            headers["Upload-Metadata"] = metadata

        response = client.post(tus.uploads_url(NOTE_ID), headers=headers)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json()["detail"] == detail

    def test_metadata_longer_than_the_limit_is_400(self, client: TestClient, auth_headers, sample_note):
        padding = ",".join(f"key{i} {'QUFB' * 20}" for i in range(60))
        headers = {
            **auth_headers,
            **tus.TUS,
            "Upload-Length": "5",
            "Upload-Metadata": f"{tus.filename_metadata('a.txt')},{padding}",
        }

        response = client.post(tus.uploads_url(NOTE_ID), headers=headers)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json()["detail"] == "Upload-Metadata is too long"

    def test_a_file_over_the_cap_is_refused_before_any_byte_is_sent(
        self, client: TestClient, auth_headers, sample_note, test_db_engine, monkeypatch
    ):
        monkeypatch.setattr(attachment_settings, "MAX_FILE_MB", 2)

        at_the_cap = tus.create(client, auth_headers, NOTE_ID, "fits.zip", 2 * MB)
        over = tus.create(client, auth_headers, NOTE_ID, "big.zip", 2 * MB + 1)

        assert at_the_cap.status_code == status.HTTP_201_CREATED
        assert over.status_code == status.HTTP_413_CONTENT_TOO_LARGE
        assert over.json()["detail"] == "File is larger than 2 MB"
        assert _row_count(test_db_engine) == 1

    def test_unfinished_uploads_count_towards_the_per_note_limit(
        self, client: TestClient, auth_headers, sample_note, test_db_engine, monkeypatch
    ):
        monkeypatch.setattr(attachment_settings, "MAX_FILES_PER_NOTE", 2)
        _created(client, auth_headers, "one.txt")
        _created(client, auth_headers, "two.txt")

        response = tus.create(client, auth_headers, NOTE_ID, "three.txt", 5)

        assert response.status_code == status.HTTP_409_CONFLICT
        assert response.json()["detail"] == "A note can have at most 2 attachments"
        assert _row_count(test_db_engine) == 2

    def test_an_expired_upload_does_not_count_towards_the_limit_and_creation_does_not_remove_it(
        self, client: TestClient, auth_headers, sample_note, test_db_engine, monkeypatch
    ):
        """Removing an upload takes time in proportion to its bytes, so no request waits for it."""
        monkeypatch.setattr(attachment_settings, "MAX_FILES_PER_NOTE", 2)
        finished = _created(client, auth_headers, "old-but-finished.txt")
        assert tus.patch(client, auth_headers, finished, 0, DATA).status_code == status.HTTP_204_NO_CONTENT
        abandoned = _created(client, auth_headers, "abandoned.txt")
        assert tus.patch(client, auth_headers, abandoned, 0, DATA[:100]).status_code == status.HTTP_204_NO_CONTENT
        _age(test_db_engine, finished, hours=25)
        _age(test_db_engine, abandoned, hours=25)

        second = tus.create(client, auth_headers, NOTE_ID, "new.txt", 5)
        third = tus.create(client, auth_headers, NOTE_ID, "one-too-many.txt", 5)

        assert second.status_code == status.HTTP_201_CREATED
        assert third.status_code == status.HTTP_409_CONFLICT
        assert _chunk_lengths(test_db_engine, tus.upload_id_of(abandoned)) == [100]
        assert _filenames(test_db_engine) == ["old-but-finished.txt", "abandoned.txt", "new.txt"]

    def test_an_upload_younger_than_the_lifetime_is_kept(
        self, client: TestClient, auth_headers, sample_note, test_db_engine
    ):
        recent = _created(client, auth_headers, "recent.txt")
        _age(test_db_engine, recent, hours=23)

        _created(client, auth_headers, "new.txt")

        assert _offset(client, auth_headers, recent) == 0

    def test_creation_for_an_unknown_note_is_404(self, client: TestClient, auth_headers, sample_note):
        response = tus.create(client, auth_headers, "missing-note", "a.txt", 5)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Note not found"


class TestOffsetReport:
    def test_a_new_upload_reports_offset_zero_and_what_the_client_declared(
        self, client: TestClient, auth_headers, sample_note
    ):
        metadata = f"{tus.filename_metadata('report.pdf')},filetype YXBwbGljYXRpb24vcGRm,is_confidential"
        created = client.post(
            tus.uploads_url(NOTE_ID),
            headers={**auth_headers, **tus.TUS, "Upload-Length": "2560", "Upload-Metadata": metadata},
        )

        response = client.head(created.headers["location"], headers={**auth_headers, **tus.TUS})

        assert response.status_code == status.HTTP_200_OK
        assert response.headers["upload-offset"] == "0"
        assert response.headers["upload-length"] == "2560"
        assert response.headers["upload-metadata"] == metadata
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["tus-resumable"] == "1.0.0"
        assert response.headers["upload-expires"] == created.headers["upload-expires"]

    def test_the_offset_follows_the_bytes_received(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)
        tus.patch(client, auth_headers, url, 0, DATA[:700])

        assert _offset(client, auth_headers, url) == 700

    def test_a_finished_upload_reports_its_full_length_and_no_expiry(
        self, client: TestClient, auth_headers, sample_note
    ):
        url = _created(client, auth_headers)
        tus.patch(client, auth_headers, url, 0, DATA)

        response = client.head(url, headers={**auth_headers, **tus.TUS})

        assert response.headers["upload-offset"] == response.headers["upload-length"] == str(len(DATA))
        assert "upload-expires" not in response.headers

    def test_an_unknown_upload_is_404_without_an_offset(self, client: TestClient, auth_headers, sample_note):
        response = client.head(tus.uploads_url(NOTE_ID, 999999), headers={**auth_headers, **tus.TUS})

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert "upload-offset" not in response.headers
        assert response.headers["tus-resumable"] == "1.0.0"

    @pytest.mark.parametrize("upload_id", [2**31, -(2**31) - 1], ids=["above", "below"])
    def test_an_id_outside_the_range_an_upload_can_have_is_404(
        self, client: TestClient, auth_headers, sample_note, upload_id: int
    ):
        url = tus.uploads_url(NOTE_ID, upload_id)

        head = client.head(url, headers={**auth_headers, **tus.TUS})
        patch = tus.patch(client, auth_headers, url, 0, DATA)
        delete = client.delete(url, headers={**auth_headers, **tus.TUS})

        assert head.status_code == patch.status_code == delete.status_code == status.HTTP_404_NOT_FOUND
        assert patch.json()["detail"] == delete.json()["detail"] == "Upload not found"

    def test_an_expired_upload_is_404(self, client: TestClient, auth_headers, sample_note, test_db_engine):
        url = _created(client, auth_headers)
        _age(test_db_engine, url, hours=25)

        head = client.head(url, headers={**auth_headers, **tus.TUS})
        patch = tus.patch(client, auth_headers, url, 0, DATA)

        assert head.status_code == patch.status_code == status.HTTP_404_NOT_FOUND
        assert patch.json()["detail"] == "Upload not found"


class TestAppend:
    def test_one_request_can_carry_the_whole_file(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)

        response = tus.patch(client, auth_headers, url, 0, DATA)

        assert response.status_code == status.HTTP_204_NO_CONTENT
        assert response.content == b""
        assert response.headers["upload-offset"] == str(len(DATA))
        assert response.headers["tus-resumable"] == "1.0.0"
        assert "upload-expires" not in response.headers
        listed = client.get(_attachments_url(), headers=auth_headers).json()
        assert [(item["id"], item["filename"], item["size"]) for item in listed] == [
            (tus.upload_id_of(url), "report.pdf", len(DATA))
        ]
        download = client.get(_attachments_url(attachment_id=tus.upload_id_of(url)), headers=auth_headers)
        assert download.content == DATA

    def test_a_file_sent_in_parts_comes_back_whole(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)

        first = tus.patch(client, auth_headers, url, 0, DATA[:1])
        second = tus.patch(client, auth_headers, url, 1, DATA[1:1500])
        third = tus.patch(client, auth_headers, url, 1500, DATA[1500:])

        assert [r.headers["upload-offset"] for r in (first, second, third)] == ["1", "1500", str(len(DATA))]
        assert first.headers["upload-expires"]
        download = client.get(_attachments_url(attachment_id=tus.upload_id_of(url)), headers=auth_headers)
        assert download.content == DATA
        assert download.headers["content-length"] == str(len(DATA))

    def test_the_bytes_are_stored_in_rows_no_larger_than_the_chunk_size(
        self, client: TestClient, auth_headers, sample_note, test_db_engine, small_chunks: int
    ):
        url = _created(client, auth_headers)

        tus.patch(client, auth_headers, url, 0, DATA[:1500])
        tus.patch(client, auth_headers, url, 1500, DATA[1500:])

        assert _chunk_lengths(test_db_engine, tus.upload_id_of(url)) == [1000, 500, 1000, 60]
        download = client.get(_attachments_url(attachment_id=tus.upload_id_of(url)), headers=auth_headers)
        assert download.content == DATA

    def test_a_request_at_the_wrong_offset_is_409_and_stores_nothing(
        self, client: TestClient, auth_headers, sample_note, test_db_engine
    ):
        url = _created(client, auth_headers)
        tus.patch(client, auth_headers, url, 0, DATA[:100])

        behind = tus.patch(client, auth_headers, url, 0, DATA[:100])
        ahead = tus.patch(client, auth_headers, url, 200, DATA[200:])

        assert behind.status_code == ahead.status_code == status.HTTP_409_CONFLICT
        assert behind.json()["detail"] == "Upload-Offset does not match the upload"
        assert _offset(client, auth_headers, url) == 100
        assert _chunk_lengths(test_db_engine, tus.upload_id_of(url)) == [100]

    @pytest.mark.parametrize("offset", [None, "abc", "-1", "9" * 5000])
    def test_a_missing_or_unusable_offset_is_400(
        self, client: TestClient, auth_headers, sample_note, offset: str | None
    ):
        url = _created(client, auth_headers)
        headers = {**auth_headers, **tus.TUS, "Content-Type": tus.PATCH_TYPE}
        if offset is not None:
            headers["Upload-Offset"] = offset

        response = client.patch(url, headers=headers, content=DATA)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json()["detail"] == "Upload-Offset must be a whole number"

    def test_a_body_that_is_not_an_offset_stream_is_415(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)

        response = client.patch(
            url,
            headers={**auth_headers, **tus.TUS, "Content-Type": "application/octet-stream", "Upload-Offset": "0"},
            content=DATA,
        )

        assert response.status_code == status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
        assert _offset(client, auth_headers, url) == 0

    def test_more_bytes_than_declared_are_413_and_the_offset_stays(
        self, client: TestClient, auth_headers, sample_note, test_db_engine
    ):
        url = _created(client, auth_headers, length=100)

        response = tus.patch(client, auth_headers, url, 0, DATA[:101])

        assert response.status_code == status.HTTP_413_CONTENT_TOO_LARGE
        assert response.json()["detail"] == "The request holds more bytes than the upload declared"
        assert _offset(client, auth_headers, url) == 0
        assert _chunk_lengths(test_db_engine, tus.upload_id_of(url)) == []

    def test_an_empty_request_to_a_finished_upload_changes_nothing(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)
        tus.patch(client, auth_headers, url, 0, DATA)

        response = tus.patch(client, auth_headers, url, len(DATA), b"")

        assert response.status_code == status.HTTP_204_NO_CONTENT
        assert response.headers["upload-offset"] == str(len(DATA))

    def test_an_unfinished_upload_is_not_an_attachment_yet(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)
        tus.patch(client, auth_headers, url, 0, DATA[:100])
        attachment_url = _attachments_url(attachment_id=tus.upload_id_of(url))

        listed = client.get(_attachments_url(), headers=auth_headers)
        download = client.get(attachment_url, headers=auth_headers)
        delete = client.delete(attachment_url, headers=auth_headers)

        assert listed.json() == []
        assert download.status_code == delete.status_code == status.HTTP_404_NOT_FOUND
        assert download.json()["detail"] == delete.json()["detail"] == "Attachment not found"
        assert _offset(client, auth_headers, url) == 100

    def test_an_upload_under_a_different_note_is_404(self, client: TestClient, auth_headers, second_note: str):
        url = _created(client, auth_headers)
        other = tus.uploads_url(second_note, tus.upload_id_of(url))

        head = client.head(other, headers={**auth_headers, **tus.TUS})
        patch = tus.patch(client, auth_headers, other, 0, DATA)
        delete = client.delete(other, headers={**auth_headers, **tus.TUS})

        assert head.status_code == patch.status_code == delete.status_code == status.HTTP_404_NOT_FOUND
        assert patch.json()["detail"] == delete.json()["detail"] == "Upload not found"
        assert _offset(client, auth_headers, url) == 0


async def _pieces(*pieces: bytes, then: BaseException | None = None) -> AsyncIterator[bytes]:
    for piece in pieces:
        yield piece
    if then is not None:
        raise then


class TestInterruptedAndRacingRequests:
    """The parts of an upload that an HTTP test client cannot produce, driven through the service."""

    async def test_bytes_received_before_the_connection_drops_are_kept(
        self, test_db_session: AsyncSession, sample_user: User, sample_note: Note, test_db_engine, small_chunks: int
    ):
        from app.services import attachment_upload_service as uploads

        created = await uploads.create_upload(
            test_db_session, sample_user, NOTE_ID, str(len(DATA)), None, tus.filename_metadata("report.pdf")
        )

        cut_off = await uploads.append_to_upload(
            test_db_session,
            sample_user,
            NOTE_ID,
            created.id,
            0,
            _pieces(DATA[:800], DATA[800:1500], then=ClientDisconnect()),
        )

        assert cut_off.offset == 1500
        assert _chunk_lengths(test_db_engine, created.id) == [1000, 500]
        resumed = await uploads.append_to_upload(
            test_db_session, sample_user, NOTE_ID, created.id, 1500, _pieces(DATA[1500:])
        )
        assert resumed.offset == resumed.length == len(DATA)
        with test_db_engine.connect() as conn:
            stored = conn.execute(
                text(
                    "SELECT string_agg(data, ''::bytea ORDER BY seq) FROM note_attachment_chunks WHERE attachment_id = :id"
                ),
                {"id": created.id},
            ).scalar_one()
        assert bytes(stored) == DATA

    async def test_a_request_cancelled_by_the_server_leaves_the_offset_and_the_stored_bytes_in_step(
        self, test_db_session: AsyncSession, sample_user: User, sample_note: Note, test_db_engine, small_chunks: int
    ):
        """At shutdown the server cancels a request that is still receiving its body."""
        from app.services import attachment_upload_service as uploads

        created = await uploads.create_upload(
            test_db_session, sample_user, NOTE_ID, str(len(DATA)), None, tus.filename_metadata("report.pdf")
        )

        with pytest.raises(asyncio.CancelledError):
            await uploads.append_to_upload(
                test_db_session,
                sample_user,
                NOTE_ID,
                created.id,
                0,
                _pieces(DATA[:800], DATA[800:1500], then=asyncio.CancelledError()),
            )

        # The 500 bytes that had not filled a chunk are dropped; the client sends them again.
        after = await uploads.upload_state(test_db_session, sample_user, NOTE_ID, created.id)
        assert after.offset == sum(_chunk_lengths(test_db_engine, created.id)) == 1000
        resumed = await uploads.append_to_upload(
            test_db_session, sample_user, NOTE_ID, created.id, after.offset, _pieces(DATA[after.offset :])
        )
        assert resumed.offset == resumed.length == len(DATA)
        with test_db_engine.connect() as conn:
            stored = conn.execute(
                text(
                    "SELECT string_agg(data, ''::bytea ORDER BY seq) FROM note_attachment_chunks WHERE attachment_id = :id"
                ),
                {"id": created.id},
            ).scalar_one()
        assert bytes(stored) == DATA

    async def test_of_two_requests_racing_for_one_offset_the_later_one_is_409(
        self,
        test_db_session: AsyncSession,
        test_async_db_session: Callable[[], AsyncSession],
        sample_user: User,
        sample_note: Note,
        test_db_engine,
    ):
        from app.services import attachment_upload_service as uploads

        created = await uploads.create_upload(
            test_db_session, sample_user, NOTE_ID, str(len(DATA)), None, tus.filename_metadata("report.pdf")
        )

        async def loser_body() -> AsyncIterator[bytes]:
            # The other request stores its bytes after this one has read the offset.
            async with test_async_db_session() as other_session:
                await uploads.append_to_upload(other_session, sample_user, NOTE_ID, created.id, 0, _pieces(DATA[:600]))
            yield b"\xff" * 600

        with pytest.raises(HTTPException) as raised:
            await uploads.append_to_upload(test_db_session, sample_user, NOTE_ID, created.id, 0, loser_body())

        assert raised.value.status_code == status.HTTP_409_CONFLICT
        assert _chunk_lengths(test_db_engine, created.id) == [600]
        assert _received(test_db_engine, created.id) == 600

    async def test_a_request_whose_upload_is_deleted_while_it_sends_is_409_and_leaves_no_bytes(
        self,
        test_db_session: AsyncSession,
        test_async_db_session: Callable[[], AsyncSession],
        sample_user: User,
        sample_note: Note,
        test_db_engine,
    ):
        from app.services import attachment_upload_service as uploads

        created = await uploads.create_upload(
            test_db_session, sample_user, NOTE_ID, str(len(DATA)), None, tus.filename_metadata("report.pdf")
        )

        async def body_sent_while_the_upload_is_deleted() -> AsyncIterator[bytes]:
            async with test_async_db_session() as other_session:
                await uploads.terminate_upload(other_session, sample_user, NOTE_ID, created.id)
            yield DATA[:600]

        with pytest.raises(HTTPException) as raised:
            await uploads.append_to_upload(
                test_db_session, sample_user, NOTE_ID, created.id, 0, body_sent_while_the_upload_is_deleted()
            )

        assert raised.value.status_code == status.HTTP_409_CONFLICT
        assert _row_count(test_db_engine) == 0
        assert _row_count(test_db_engine, "note_attachment_chunks") == 0

    async def test_no_transaction_is_open_while_the_body_of_an_accepted_request_arrives(
        self, test_db_session: AsyncSession, sample_user: User, sample_note: Note, small_chunks: int
    ):
        """The client sets the pace of the body, so an open transaction would keep a pool connection waiting."""
        from app.services import attachment_upload_service as uploads

        created = await uploads.create_upload(
            test_db_session, sample_user, NOTE_ID, str(len(DATA)), None, tus.filename_metadata("report.pdf")
        )
        in_transaction_as_each_piece_is_taken: list[bool] = []

        async def body() -> AsyncIterator[bytes]:
            for piece in (DATA[:800], DATA[800:1500], DATA[1500:]):
                in_transaction_as_each_piece_is_taken.append(test_db_session.in_transaction())
                yield piece

        stored = await uploads.append_to_upload(test_db_session, sample_user, NOTE_ID, created.id, 0, body())

        assert stored.offset == len(DATA)
        assert in_transaction_as_each_piece_is_taken == [False, False, False]


class TestExpiredUploadRemoval:
    """Expired uploads are removed by a sweep that runs beside the requests, not inside one."""

    @staticmethod
    async def _started(db: AsyncSession, user: User, note_id: str, filename: str, data: bytes) -> int:
        """Start an upload of len(DATA) bytes, store ``data`` for it, and return its id."""
        from app.services import attachment_upload_service as uploads

        created = await uploads.create_upload(db, user, note_id, str(len(DATA)), None, tus.filename_metadata(filename))
        await uploads.append_to_upload(db, user, note_id, created.id, 0, _pieces(data))
        return created.id

    async def test_expired_uploads_of_every_note_and_user_are_removed_with_their_bytes(
        self,
        test_db_session: AsyncSession,
        sample_user: User,
        sample_note: Note,
        other_user_headers,
        test_db_engine,
        test_async_db_engine,
    ):
        from app.services import attachment_upload_service as uploads

        other_user = await test_db_session.scalar(select(User).filter(User.username == "otheruser"))
        mine = await self._started(test_db_session, sample_user, NOTE_ID, "mine.txt", DATA[:100])
        theirs = await self._started(test_db_session, other_user, "other-note-1", "theirs.txt", DATA[:200])
        finished = await self._started(test_db_session, sample_user, NOTE_ID, "finished.txt", DATA)
        young = await self._started(test_db_session, sample_user, NOTE_ID, "young.txt", DATA[:300])
        for upload_id in (mine, theirs, finished):
            _age_upload(test_db_engine, upload_id, hours=25)
        _age_upload(test_db_engine, young, hours=23)

        removed = await uploads.remove_expired_uploads(async_sessionmaker(test_async_db_engine, expire_on_commit=False))

        assert removed == 2
        assert _filenames(test_db_engine) == ["finished.txt", "young.txt"]
        assert _chunk_lengths(test_db_engine, mine) == _chunk_lengths(test_db_engine, theirs) == []
        assert _chunk_lengths(test_db_engine, finished) == [len(DATA)]
        assert _chunk_lengths(test_db_engine, young) == [300]

    async def test_an_upload_that_another_worker_is_removing_is_skipped_without_waiting(
        self, test_db_session: AsyncSession, sample_user: User, sample_note: Note, test_db_engine, test_async_db_engine
    ):
        from app.services import attachment_upload_service as uploads

        held = await self._started(test_db_session, sample_user, NOTE_ID, "held.txt", DATA[:100])
        free = await self._started(test_db_session, sample_user, NOTE_ID, "free.txt", DATA[:100])
        _age_upload(test_db_engine, held, hours=25)
        _age_upload(test_db_engine, free, hours=25)

        with test_db_engine.begin() as another_worker:
            another_worker.execute(text("SELECT id FROM note_attachments WHERE id = :id FOR UPDATE"), {"id": held})
            removed = await asyncio.wait_for(
                uploads.remove_expired_uploads(async_sessionmaker(test_async_db_engine, expire_on_commit=False)),
                timeout=10,
            )

        assert removed == 1
        assert _filenames(test_db_engine) == ["held.txt"]

    async def test_the_sweep_keeps_removing_what_expires_and_survives_a_round_that_fails(
        self,
        test_db_session: AsyncSession,
        sample_user: User,
        sample_note: Note,
        test_db_engine,
        test_async_db_engine,
        caplog: pytest.LogCaptureFixture,
    ):
        from app.services import attachment_upload_service as uploads

        session_factory = async_sessionmaker(test_async_db_engine, expire_on_commit=False)
        rounds = 0

        def a_factory_that_fails_once() -> AsyncSession:
            nonlocal rounds
            rounds += 1
            if rounds == 1:
                raise RuntimeError("the database is away")
            return session_factory()

        abandoned = await self._started(test_db_session, sample_user, NOTE_ID, "abandoned.txt", DATA[:100])
        _age_upload(test_db_engine, abandoned, hours=25)

        with caplog.at_level(logging.INFO, logger="app.services.attachment_upload_service"):
            sweep = asyncio.create_task(uploads.sweep_expired_uploads(a_factory_that_fails_once, every_seconds=0.01))
            try:
                async with asyncio.timeout(10):
                    while "Removed 1 expired uploads" not in caplog.text:
                        await asyncio.sleep(0.01)
            finally:
                sweep.cancel()
                await asyncio.gather(sweep, return_exceptions=True)

        assert rounds >= 2
        assert "Could not remove expired uploads" in caplog.text
        assert _row_count(test_db_engine) == 0


def _patch_in_pieces(
    client: TestClient,
    url: str,
    headers: dict[str, str],
    pieces: list[bytes],
    *,
    declare_length: bool = True,
    as_piece_is_taken: Callable[[int], None] | None = None,
    stops_after: int | None = None,
    drops_after: int | None = None,
) -> tuple[int, int]:
    """Send a PATCH into the ASGI app with its body in separate messages, as a server delivers it.

    Returns the response status and how many body messages the app had taken
    when it started to answer. The HTTP test client cannot show the second
    number: it hands the app the whole body at once. With ``stops_after`` the
    client sends that many pieces and then nothing more; with ``drops_after``
    its connection breaks after that many pieces.
    """
    request_headers = {"host": "testserver", **tus.TUS, **headers}
    if declare_length:
        request_headers["Content-Length"] = str(sum(len(piece) for piece in pieces))
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "PATCH",
        "scheme": "http",
        "path": url,
        "raw_path": url.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": [(name.lower().encode(), value.encode()) for name, value in request_headers.items()],
        "client": ("testclient", 50000),
        "server": ("testserver", 80),
    }
    result: dict[str, int] = {"taken": 0}

    async def run() -> None:
        answered = anyio.Event()

        async def receive() -> dict[str, object]:
            index = result["taken"]
            if index == drops_after:
                return {"type": "http.disconnect"}
            if index == len(pieces) or index == stops_after:
                # The body has ended: like a server, say nothing more until the answer is out.
                await answered.wait()
                return {"type": "http.disconnect"}
            if as_piece_is_taken is not None:
                as_piece_is_taken(index)
            result["taken"] = index + 1
            return {"type": "http.request", "body": pieces[index], "more_body": index + 1 < len(pieces)}

        async def send(message: dict[str, object]) -> None:
            if message["type"] == "http.response.start":
                result["status"] = int(str(message["status"]))
                result["taken_when_answered"] = result["taken"]
            elif message["type"] == "http.response.body" and not message.get("more_body", False):
                answered.set()

        await client.app(scope, receive, send)

    assert client.portal is not None
    client.portal.call(run)
    return result["status"], result["taken_when_answered"]


class TestDroppedConnection:
    def test_the_bytes_sent_before_the_connection_dropped_are_stored_and_the_upload_continues(
        self, client: TestClient, auth_headers, sample_note, small_chunks: int
    ):
        url = _created(client, auth_headers)
        headers = {**auth_headers, "Content-Type": tus.PATCH_TYPE, "Upload-Offset": "0"}

        _patch_in_pieces(client, url, headers, [DATA[:1000], DATA[1000:1500], DATA[1500:]], drops_after=2)

        assert _offset(client, auth_headers, url) == 1500
        assert tus.patch(client, auth_headers, url, 1500, DATA[1500:]).status_code == status.HTTP_204_NO_CONTENT
        download = client.get(_attachments_url(attachment_id=tus.upload_id_of(url)), headers=auth_headers)
        assert download.content == DATA


class TestRefusedRequestBody:
    """A request that is refused is answered only after its body has been read.

    Behind a proxy the answer otherwise never arrives: the proxy is still
    sending the body when the connection closes, and reports an error of its
    own in place of the reason the request was refused.
    """

    PIECES = [DATA[:100], DATA[100:200], DATA[200:300]]

    def _headers(self, auth_headers: dict[str, str], **changes: str) -> dict[str, str]:
        return {**auth_headers, "Content-Type": tus.PATCH_TYPE, "Upload-Offset": "0", **changes}

    @pytest.mark.parametrize(
        ("changes", "expected"),
        [
            ({"Authorization": "Bearer not-a-token"}, status.HTTP_401_UNAUTHORIZED),
            ({"Tus-Resumable": "0.2.2"}, status.HTTP_412_PRECONDITION_FAILED),
            ({"Content-Type": "text/plain"}, status.HTTP_415_UNSUPPORTED_MEDIA_TYPE),
            ({"Upload-Offset": "5"}, status.HTTP_409_CONFLICT),
        ],
        ids=["bad-token", "wrong-protocol-version", "wrong-content-type", "wrong-offset"],
    )
    def test_the_whole_body_is_read_before_the_refusal(
        self, client: TestClient, auth_headers, sample_note, changes: dict[str, str], expected: int
    ):
        url = _created(client, auth_headers)

        answer, taken = _patch_in_pieces(client, url, self._headers(auth_headers, **changes), self.PIECES)

        assert (answer, taken) == (expected, len(self.PIECES))
        assert _offset(client, auth_headers, url) == 0

    def test_the_body_sent_to_an_unknown_upload_is_read(self, client: TestClient, auth_headers, sample_note):
        unknown = tus.uploads_url(NOTE_ID, 999999)

        answer, taken = _patch_in_pieces(client, unknown, self._headers(auth_headers), self.PIECES)

        assert (answer, taken) == (status.HTTP_404_NOT_FOUND, len(self.PIECES))

    def test_a_body_longer_than_the_upload_is_read(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers, length=200)

        answer, taken = _patch_in_pieces(client, url, self._headers(auth_headers), self.PIECES)

        assert (answer, taken) == (status.HTTP_413_CONTENT_TOO_LARGE, len(self.PIECES))
        assert _offset(client, auth_headers, url) == 0

    def test_the_rest_is_read_when_the_request_loses_its_offset_part_way(
        self, client: TestClient, auth_headers, sample_note, test_db_engine: Engine, small_chunks: int
    ):
        """Another request moves the upload on while this one is half stored."""
        pieces = [DATA[:1000], DATA[1000:2000], DATA[2000:2500], DATA[2500:]]
        url = _created(client, auth_headers)

        def another_request_stores_a_byte(index: int) -> None:
            if index == 1:
                with test_db_engine.begin() as conn:
                    conn.execute(
                        text("UPDATE note_attachments SET received_bytes = received_bytes + 1 WHERE id = :id"),
                        {"id": tus.upload_id_of(url)},
                    )

        answer, taken = _patch_in_pieces(
            client, url, self._headers(auth_headers), pieces, as_piece_is_taken=another_request_stores_a_byte
        )

        assert (answer, taken) == (status.HTTP_409_CONFLICT, len(pieces))

    def test_a_refused_body_above_the_limit_is_not_read(
        self, client: TestClient, auth_headers, sample_note, monkeypatch: pytest.MonkeyPatch
    ):
        from app.routers import attachment_uploads

        monkeypatch.setattr(attachment_uploads, "REFUSED_BODY_LIMIT", 299)
        url = _created(client, auth_headers)

        answer, taken = _patch_in_pieces(
            client, url, self._headers(auth_headers, **{"Upload-Offset": "5"}), self.PIECES
        )

        assert (answer, taken) == (status.HTTP_409_CONFLICT, 0)

    def test_a_refused_body_of_undeclared_length_is_not_read(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)

        answer, taken = _patch_in_pieces(
            client, url, self._headers(auth_headers, **{"Upload-Offset": "5"}), self.PIECES, declare_length=False
        )

        assert (answer, taken) == (status.HTTP_409_CONFLICT, 0)

    def test_a_refused_body_that_stops_arriving_is_not_waited_for(
        self, client: TestClient, auth_headers, sample_note, monkeypatch: pytest.MonkeyPatch
    ):
        from app.routers import attachment_uploads

        monkeypatch.setattr(attachment_uploads, "REFUSED_BODY_SECONDS", 0.05)
        url = _created(client, auth_headers)

        answer, taken = _patch_in_pieces(
            client, url, self._headers(auth_headers, **{"Upload-Offset": "5"}), self.PIECES, stops_after=1
        )

        assert (answer, taken) == (status.HTTP_409_CONFLICT, 1)

    def test_no_database_session_is_open_while_a_refused_body_is_read(
        self, client: TestClient, auth_headers, sample_note, test_async_db_session, monkeypatch: pytest.MonkeyPatch
    ):
        """The client sets the pace of the body, so a session held meanwhile would keep a pool connection waiting."""
        from app.database.database import get_async_db
        from app.main import app

        open_sessions = 0
        open_as_each_piece_is_taken: list[int] = []

        async def counted_db() -> AsyncIterator[AsyncSession]:
            nonlocal open_sessions
            session = test_async_db_session()
            open_sessions += 1
            try:
                yield session
            finally:
                await session.close()
                open_sessions -= 1

        url = _created(client, auth_headers)
        monkeypatch.setitem(app.dependency_overrides, get_async_db, counted_db)

        answer, taken = _patch_in_pieces(
            client,
            url,
            self._headers(auth_headers, **{"Upload-Offset": "5"}),
            self.PIECES,
            as_piece_is_taken=lambda _index: open_as_each_piece_is_taken.append(open_sessions),
        )

        assert (answer, taken) == (status.HTTP_409_CONFLICT, len(self.PIECES))
        assert open_as_each_piece_is_taken == [0, 0, 0]

    def test_an_accepted_request_is_stored_from_its_pieces(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers, length=300)

        answer, taken = _patch_in_pieces(client, url, self._headers(auth_headers), self.PIECES)

        assert (answer, taken) == (status.HTTP_204_NO_CONTENT, len(self.PIECES))
        assert _offset(client, auth_headers, url) == 300


class TestDownloadStream:
    async def test_the_request_session_is_released_before_the_file_is_streamed(
        self, test_db_session: AsyncSession, sample_user: User, sample_note: Note, test_async_db_engine
    ):
        """The client sets the pace of a download, so the session that checked the request must not wait with it."""
        from app.services import attachment_service
        from app.services import attachment_upload_service as uploads

        created = await uploads.create_upload(
            test_db_session, sample_user, NOTE_ID, str(len(DATA)), None, tus.filename_metadata("report.pdf")
        )
        await uploads.append_to_upload(test_db_session, sample_user, NOTE_ID, created.id, 0, _pieces(DATA))
        session_factory = async_sessionmaker(test_async_db_engine, expire_on_commit=False)

        response = await attachment_service.download_attachment(
            test_db_session, session_factory, sample_user, NOTE_ID, created.id
        )

        assert not test_db_session.in_transaction()
        assert b"".join([bytes(piece) async for piece in response.body_iterator]) == DATA


class TestTermination:
    def test_delete_removes_an_unfinished_upload_and_its_bytes(
        self, client: TestClient, auth_headers, sample_note, test_db_engine
    ):
        url = _created(client, auth_headers)
        tus.patch(client, auth_headers, url, 0, DATA[:100])

        response = client.delete(url, headers={**auth_headers, **tus.TUS})

        assert response.status_code == status.HTTP_204_NO_CONTENT
        assert response.headers["tus-resumable"] == "1.0.0"
        assert client.head(url, headers={**auth_headers, **tus.TUS}).status_code == status.HTTP_404_NOT_FOUND
        assert _row_count(test_db_engine) == 0
        assert _row_count(test_db_engine, "note_attachment_chunks") == 0

    def test_delete_removes_a_finished_upload_from_the_note(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)
        tus.patch(client, auth_headers, url, 0, DATA)

        response = client.delete(url, headers={**auth_headers, **tus.TUS})

        assert response.status_code == status.HTTP_204_NO_CONTENT
        assert client.get(_attachments_url(), headers=auth_headers).json() == []

    def test_delete_of_an_unknown_upload_is_404(self, client: TestClient, auth_headers, sample_note):
        response = client.delete(tus.uploads_url(NOTE_ID, 999999), headers={**auth_headers, **tus.TUS})

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Upload not found"


class TestMethodOverride:
    def test_a_post_can_stand_in_for_patch(self, client: TestClient, auth_headers, sample_note):
        url = _created(client, auth_headers)

        response = client.post(
            url,
            headers={
                **auth_headers,
                **tus.TUS,
                "X-HTTP-Method-Override": "PATCH",
                "Content-Type": tus.PATCH_TYPE,
                "Upload-Offset": "0",
            },
            content=DATA,
        )

        assert response.status_code == status.HTTP_204_NO_CONTENT
        assert response.headers["upload-offset"] == str(len(DATA))

    def test_a_post_can_stand_in_for_delete(self, client: TestClient, auth_headers, sample_note, test_db_engine):
        url = _created(client, auth_headers)

        response = client.post(url, headers={**auth_headers, **tus.TUS, "X-HTTP-Method-Override": "DELETE"})

        assert response.status_code == status.HTTP_204_NO_CONTENT
        assert _row_count(test_db_engine) == 0

    @pytest.mark.parametrize("override", [None, "PUT", "GET"])
    def test_a_post_without_a_usable_override_is_405(
        self, client: TestClient, auth_headers, sample_note, override: str | None
    ):
        url = _created(client, auth_headers)
        headers = {**auth_headers, **tus.TUS}
        if override is not None:
            headers["X-HTTP-Method-Override"] = override

        response = client.post(url, headers=headers, content=DATA)

        assert response.status_code == status.HTTP_405_METHOD_NOT_ALLOWED
        assert _offset(client, auth_headers, url) == 0


UPLOAD_ROUTES = [
    ("POST", tus.uploads_url(NOTE_ID)),
    ("HEAD", tus.uploads_url(NOTE_ID, 1)),
    ("PATCH", tus.uploads_url(NOTE_ID, 1)),
    ("DELETE", tus.uploads_url(NOTE_ID, 1)),
    ("POST", tus.uploads_url(NOTE_ID, 1)),
]


class TestAuthAndIsolation:
    @pytest.mark.parametrize(("method", "url"), UPLOAD_ROUTES)
    def test_every_upload_route_requires_credentials(self, client: TestClient, sample_note, method: str, url: str):
        response = client.request(method, url, headers={**tus.TUS, "X-HTTP-Method-Override": "PATCH"})

        assert response.status_code == status.HTTP_401_UNAUTHORIZED
        assert response.headers["tus-resumable"] == "1.0.0"

    def test_a_refused_upload_request_leaves_the_protocol_header_off_the_other_routes(
        self, client: TestClient, sample_note
    ):
        bad_token = {"Authorization": "Bearer not-a-token"}

        refused = client.head(tus.uploads_url(NOTE_ID, 1), headers={**bad_token, **tus.TUS})
        elsewhere = client.get("/api/notes/", headers=bad_token)

        assert refused.status_code == elsewhere.status_code == status.HTTP_401_UNAUTHORIZED
        assert refused.headers["tus-resumable"] == "1.0.0"
        assert "tus-resumable" not in elsewhere.headers

    def test_another_user_gets_note_not_found_on_every_upload_route(
        self, client: TestClient, auth_headers, sample_note, other_user_headers, test_db_engine
    ):
        url = _created(client, auth_headers)

        responses = [
            tus.create(client, other_user_headers, NOTE_ID, "a.txt", 5),
            tus.patch(client, other_user_headers, url, 0, DATA),
            client.delete(url, headers={**other_user_headers, **tus.TUS}),
        ]
        head = client.head(url, headers={**other_user_headers, **tus.TUS})

        assert head.status_code == status.HTTP_404_NOT_FOUND
        for response in responses:
            assert response.status_code == status.HTTP_404_NOT_FOUND
            assert response.json()["detail"] == "Note not found"
        assert _offset(client, auth_headers, url) == 0
        assert _row_count(test_db_engine) == 1


class TestCrossOrigin:
    """A UI served from another origin than the API (local development) drives the same protocol."""

    ORIGIN = "http://localhost:5173"

    @pytest.mark.parametrize("method", ["POST", "HEAD", "PATCH", "DELETE"])
    def test_a_browser_on_an_allowed_origin_may_send_the_upload_methods(self, client: TestClient, method: str):
        response = client.options(
            tus.uploads_url(NOTE_ID, 1),
            headers={
                "Origin": self.ORIGIN,
                "Access-Control-Request-Method": method,
                "Access-Control-Request-Headers": "authorization,content-type,tus-resumable,upload-offset",
            },
        )

        assert response.status_code == status.HTTP_200_OK
        assert method in response.headers["access-control-allow-methods"]

    def test_a_browser_on_an_allowed_origin_can_read_the_protocol_headers(
        self, client: TestClient, auth_headers, sample_note
    ):
        response = tus.create(client, {**auth_headers, "Origin": self.ORIGIN}, NOTE_ID, "a.txt", 5)

        exposed = {name.strip().lower() for name in response.headers["access-control-expose-headers"].split(",")}
        assert {
            "location",
            "upload-offset",
            "upload-length",
            "upload-expires",
            "upload-metadata",
            "tus-resumable",
            "tus-version",
            "tus-extension",
            "tus-max-size",
        } <= exposed
