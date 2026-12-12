"""
Integration tests for the note attachment endpoints under /api/notes/{note_id}/attachments.

Covers the checks on a new file (type, size, filename, per-note count), the limits route, listing,
download bytes and headers, deletion, authentication, cross-user isolation, cascades on note
and account deletion, and that metadata queries never read the stored bytes. Files are uploaded
through the resumable upload routes, which test_attachment_uploads.py covers in their own right.
"""

from collections.abc import Iterator

import pytest
from fastapi import status
from fastapi.testclient import TestClient
from sqlalchemy import event, text
from sqlalchemy.engine import Engine
from sqlalchemy.ext.asyncio import AsyncEngine

from app import attachment_settings
from app.models.note_attachment import NoteAttachment
from tests.integration.attachments import tus

NOTE_ID = "test-note-1"
LIMITS_URL = "/api/attachments/limits"
MB = 1024 * 1024
PDF_BYTES = b"%PDF-1.7\n" + bytes(range(256)) * 4


def _url(note_id: str = NOTE_ID, attachment_id: int | str | None = None) -> str:
    base = f"/api/notes/{note_id}/attachments"
    return base if attachment_id is None else f"{base}/{attachment_id}"


def _upload(
    client: TestClient,
    headers: dict[str, str],
    filename: str = "report.pdf",
    data: bytes = PDF_BYTES,
    note_id: str = NOTE_ID,
):
    """Upload a file. Returns the first response that is not a success, or the last one."""
    return tus.upload(client, headers, note_id, filename, data)


def _uploaded(client: TestClient, headers: dict[str, str], **kwargs) -> dict:
    """Upload a file and return its metadata as the list route reports it."""
    note_id = kwargs.get("note_id", NOTE_ID)
    before = {item["id"] for item in client.get(_url(note_id), headers=headers).json()}
    response = _upload(client, headers, **kwargs)
    assert response.status_code == status.HTTP_204_NO_CONTENT, response.text
    (created,) = [item for item in client.get(_url(note_id), headers=headers).json() if item["id"] not in before]
    return created


def _attachment_count(engine: Engine, table: str = "note_attachments") -> int:
    with engine.connect() as conn:
        return conn.execute(text(f"SELECT count(*) FROM {table}")).scalar_one()


@pytest.fixture
def captured_sql(test_async_db_engine: AsyncEngine) -> Iterator[list[str]]:
    """Every SQL statement the app runs while the fixture is active."""
    statements: list[str] = []

    def _capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    target = test_async_db_engine.sync_engine
    event.listen(target, "before_cursor_execute", _capture)
    try:
        yield statements
    finally:
        event.remove(target, "before_cursor_execute", _capture)


class TestUpload:
    def test_upload_returns_metadata(self, client: TestClient, auth_headers, sample_note):
        data = _uploaded(client, auth_headers)

        assert set(data) == {"id", "noteId", "filename", "contentType", "size", "createdAt"}
        assert isinstance(data["id"], int)
        assert data["noteId"] == NOTE_ID
        assert data["filename"] == "report.pdf"
        assert data["contentType"] == "application/pdf"
        assert data["size"] == len(PDF_BYTES)
        assert "T" in data["createdAt"]

    def test_the_type_the_client_declares_is_ignored(self, client: TestClient, auth_headers, sample_note):
        created = client.post(
            tus.uploads_url(NOTE_ID),
            headers={
                **auth_headers,
                **tus.TUS,
                "Upload-Length": "5",
                "Upload-Metadata": f"{tus.filename_metadata('notes.txt')},filetype dGV4dC9odG1s",
            },
        )
        tus.patch(client, auth_headers, created.headers["location"], 0, b"hello")

        (listed,) = client.get(_url(), headers=auth_headers).json()

        assert listed["contentType"] == "text/plain"

    @pytest.mark.parametrize(
        ("filename", "expected_type"),
        [
            ("Scan.PDF", "application/pdf"),
            ("photo.JPEG", "image/jpeg"),
            ("sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            ("archive.tar.gz", "application/gzip"),
            ("readme.md", "text/markdown"),
            ("data.csv", "text/csv"),
            ("pic.webp", "image/webp"),
        ],
    )
    def test_allowed_extensions_map_to_fixed_types(
        self, client: TestClient, auth_headers, sample_note, filename: str, expected_type: str
    ):
        data = _uploaded(client, auth_headers, filename=filename, data=b"x")

        assert data["contentType"] == expected_type

    @pytest.mark.parametrize(
        "filename",
        ["page.html", "page.htm", "image.svg", "script.js", "setup.exe", "README", "trailingdot.", "PAGE.HTML"],
    )
    def test_disallowed_type_is_415(self, client: TestClient, auth_headers, sample_note, test_db_engine, filename: str):
        response = _upload(client, auth_headers, filename=filename)

        assert response.status_code == status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
        assert response.json()["detail"] == "File type not allowed"
        assert _attachment_count(test_db_engine) == 0

    def test_file_at_the_cap_is_accepted(self, client: TestClient, auth_headers, sample_note, monkeypatch):
        monkeypatch.setattr(attachment_settings, "MAX_FILE_MB", 2)

        data = _uploaded(client, auth_headers, filename="big.zip", data=b"a" * (2 * MB))

        assert data["size"] == 2 * MB

    def test_file_over_the_cap_is_413(self, client: TestClient, auth_headers, sample_note, test_db_engine, monkeypatch):
        monkeypatch.setattr(attachment_settings, "MAX_FILE_MB", 2)

        response = _upload(client, auth_headers, filename="big.zip", data=b"a" * (2 * MB + 1))

        assert response.status_code == status.HTTP_413_CONTENT_TOO_LARGE
        assert response.json()["detail"] == "File is larger than 2 MB"
        assert _attachment_count(test_db_engine) == 0

    def test_empty_file_is_400(self, client: TestClient, auth_headers, sample_note):
        response = _upload(client, auth_headers, data=b"")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json()["detail"] == "File is empty"

    @pytest.mark.parametrize("filename", ["   ", "folder/", "../"])
    def test_blank_filename_is_400(self, client: TestClient, auth_headers, sample_note, filename: str):
        response = _upload(client, auth_headers, filename=filename)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json()["detail"] == "Filename is required"

    def test_long_filename_is_400(self, client: TestClient, auth_headers, sample_note):
        response = _upload(client, auth_headers, filename="a" * 252 + ".pdf")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json()["detail"] == "Filename is too long"

    def test_filename_of_exactly_255_characters_is_accepted(self, client: TestClient, auth_headers, sample_note):
        name = "a" * 251 + ".pdf"

        assert _uploaded(client, auth_headers, filename=name)["filename"] == name

    @pytest.mark.parametrize(
        ("raw", "clean"),
        [
            ("../../etc/report.pdf", "report.pdf"),
            ("  spaced name.pdf  ", "spaced name.pdf"),
        ],
    )
    def test_filename_is_sanitized(self, client: TestClient, auth_headers, sample_note, raw: str, clean: str):
        assert _uploaded(client, auth_headers, filename=raw)["filename"] == clean

    def test_a_quote_in_the_filename_is_kept(self, client: TestClient, auth_headers, sample_note):
        assert _uploaded(client, auth_headers, filename='say "hi".txt')["filename"] == 'say "hi".txt'

    def test_duplicate_filenames_are_allowed(self, client: TestClient, auth_headers, sample_note):
        first = _uploaded(client, auth_headers)
        second = _uploaded(client, auth_headers)

        assert first["id"] != second["id"]
        assert first["filename"] == second["filename"]

    def test_attachment_past_the_per_note_limit_is_409(
        self, client: TestClient, auth_headers, sample_note, test_db_engine, monkeypatch
    ):
        monkeypatch.setattr(attachment_settings, "MAX_FILES_PER_NOTE", 3)
        for i in range(3):
            _uploaded(client, auth_headers, filename=f"f{i}.txt", data=b"x")

        response = _upload(client, auth_headers, filename="one-more.txt", data=b"x")

        assert response.status_code == status.HTTP_409_CONFLICT
        assert response.json()["detail"] == "A note can have at most 3 attachments"
        assert _attachment_count(test_db_engine) == 3

    def test_upload_to_unknown_note_is_404(self, client: TestClient, auth_headers, sample_note):
        response = _upload(client, auth_headers, note_id="missing-note")

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Note not found"

    def test_the_attachments_collection_takes_no_multipart_upload(
        self, client: TestClient, auth_headers, sample_note, test_db_engine
    ):
        response = client.post(_url(), headers=auth_headers, files={"file": ("a.txt", b"x", "text/plain")})

        assert response.status_code == status.HTTP_405_METHOD_NOT_ALLOWED
        assert _attachment_count(test_db_engine) == 0


class TestLimits:
    def test_limits_report_the_settings(self, client: TestClient, auth_headers, monkeypatch):
        monkeypatch.setattr(attachment_settings, "MAX_FILE_MB", 25)
        monkeypatch.setattr(attachment_settings, "MAX_FILES_PER_NOTE", 7)

        response = client.get(LIMITS_URL, headers=auth_headers)

        assert response.status_code == status.HTTP_200_OK
        assert response.json() == {"maxFileBytes": 25 * MB, "maxFilesPerNote": 7}

    def test_limits_require_credentials(self, client: TestClient):
        response = client.get(LIMITS_URL)

        assert response.status_code == status.HTTP_401_UNAUTHORIZED


class TestList:
    def test_empty_list(self, client: TestClient, auth_headers, sample_note):
        response = client.get(_url(), headers=auth_headers)

        assert response.status_code == status.HTTP_200_OK
        assert response.json() == []

    def test_list_is_ordered_by_creation(self, client: TestClient, auth_headers, sample_note, test_db_engine):
        ids = [_uploaded(client, auth_headers, filename=f"{n}.txt", data=b"x")["id"] for n in ("c", "a", "b")]
        # Same created_at for the last two: id breaks the tie.
        with test_db_engine.begin() as conn:
            conn.execute(
                text("UPDATE note_attachments SET created_at = '2030-01-01T00:00:00Z' WHERE id = :id"), {"id": ids[0]}
            )
            conn.execute(
                text("UPDATE note_attachments SET created_at = '2020-01-01T00:00:00Z' WHERE id = ANY(:ids)"),
                {"ids": ids[1:]},
            )

        listed = client.get(_url(), headers=auth_headers).json()

        assert [item["id"] for item in listed] == [ids[1], ids[2], ids[0]]
        assert [item["filename"] for item in listed] == ["a.txt", "b.txt", "c.txt"]

    def test_list_only_returns_this_notes_attachments(self, client: TestClient, auth_headers, second_note):
        _uploaded(client, auth_headers, filename="one.txt", data=b"1")
        _uploaded(client, auth_headers, filename="two.txt", data=b"2", note_id=second_note)

        listed = client.get(_url(), headers=auth_headers).json()

        assert [item["filename"] for item in listed] == ["one.txt"]

    def test_list_unknown_note_is_404(self, client: TestClient, auth_headers, sample_note):
        response = client.get(_url("missing-note"), headers=auth_headers)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Note not found"

    def test_listing_never_reads_the_stored_bytes(
        self, client: TestClient, auth_headers, sample_note, captured_sql: list[str]
    ):
        _uploaded(client, auth_headers)
        captured_sql.clear()

        client.get(_url(), headers=auth_headers)

        assert [s for s in captured_sql if "note_attachments" in s], captured_sql
        assert not [s for s in captured_sql if "note_attachment_chunks" in s]

    def test_the_attachment_row_holds_no_file_bytes(self):
        assert "data" not in NoteAttachment.__table__.c


class TestDownload:
    def test_download_round_trips_bytes_with_safe_headers(self, client: TestClient, auth_headers, sample_note):
        attachment = _uploaded(client, auth_headers)

        response = client.get(_url(attachment_id=attachment["id"]), headers=auth_headers)

        assert response.status_code == status.HTTP_200_OK
        assert response.content == PDF_BYTES
        assert response.headers["content-type"] == "application/pdf"
        assert (
            response.headers["content-disposition"]
            == "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf"
        )
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["cache-control"] == "private, no-store"
        assert response.headers["content-length"] == str(len(PDF_BYTES))

    def test_text_types_are_served_without_a_charset(self, client: TestClient, auth_headers, sample_note):
        attachment = _uploaded(client, auth_headers, filename="a.txt", data=b"plain")

        response = client.get(_url(attachment_id=attachment["id"]), headers=auth_headers)

        assert response.headers["content-type"] == "text/plain"

    def test_non_ascii_filename(self, client: TestClient, auth_headers, sample_note):
        attachment = _uploaded(client, auth_headers, filename="résumé 履歴.pdf")

        response = client.get(_url(attachment_id=attachment["id"]), headers=auth_headers)

        assert attachment["filename"] == "résumé 履歴.pdf"
        assert response.headers["content-disposition"] == (
            "attachment; filename=\"r_sum_ __.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E5%B1%A5%E6%AD%B4.pdf"
        )

    def test_quote_and_backslash_in_filename(self, client: TestClient, auth_headers, sample_note, test_db_engine):
        # An upload never stores a backslash in a name, so the rows are written directly.
        with test_db_engine.begin() as conn:
            attachment_id = conn.execute(
                text(
                    "INSERT INTO note_attachments (note_id, filename, content_type, size_bytes, received_bytes) "
                    "VALUES (:note_id, :filename, 'text/plain', 1, 1) RETURNING id"
                ),
                {"note_id": NOTE_ID, "filename": 'say "hi"\\x.txt'},
            ).scalar_one()
            conn.execute(
                text("INSERT INTO note_attachment_chunks (attachment_id, seq, data) VALUES (:id, 0, :data)"),
                {"id": attachment_id, "data": b"q"},
            )

        response = client.get(_url(attachment_id=attachment_id), headers=auth_headers)

        assert response.status_code == status.HTTP_200_OK
        assert response.content == b"q"
        assert response.headers["content-disposition"] == (
            "attachment; filename=\"say _hi__x.txt\"; filename*=UTF-8''say%20%22hi%22%5Cx.txt"
        )

    def test_unknown_attachment_is_404(self, client: TestClient, auth_headers, sample_note):
        response = client.get(_url(attachment_id=999999), headers=auth_headers)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Attachment not found"

    @pytest.mark.parametrize("attachment_id", [2**31, -(2**31) - 1], ids=["above", "below"])
    def test_an_id_outside_the_range_an_attachment_can_have_is_404(
        self, client: TestClient, auth_headers, sample_note, attachment_id: int
    ):
        download = client.get(_url(attachment_id=attachment_id), headers=auth_headers)
        delete = client.delete(_url(attachment_id=attachment_id), headers=auth_headers)

        assert download.status_code == delete.status_code == status.HTTP_404_NOT_FOUND
        assert download.json()["detail"] == delete.json()["detail"] == "Attachment not found"

    def test_unknown_note_is_note_404(self, client: TestClient, auth_headers, sample_note):
        attachment = _uploaded(client, auth_headers)

        response = client.get(_url("missing-note", attachment["id"]), headers=auth_headers)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Note not found"

    def test_attachment_under_a_different_note_is_404(self, client: TestClient, auth_headers, second_note):
        attachment = _uploaded(client, auth_headers)

        response = client.get(_url(second_note, attachment["id"]), headers=auth_headers)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Attachment not found"


class TestDelete:
    def test_delete_removes_the_attachment(self, client: TestClient, auth_headers, sample_note, test_db_engine):
        keep = _uploaded(client, auth_headers, filename="keep.txt", data=b"k")
        drop = _uploaded(client, auth_headers, filename="drop.txt", data=b"d")

        response = client.delete(_url(attachment_id=drop["id"]), headers=auth_headers)

        assert response.status_code == status.HTTP_200_OK
        assert response.json() == {"message": "Attachment deleted successfully", "deleted_id": str(drop["id"])}
        assert [item["id"] for item in client.get(_url(), headers=auth_headers).json()] == [keep["id"]]
        assert client.get(_url(attachment_id=drop["id"]), headers=auth_headers).status_code == 404
        assert _attachment_count(test_db_engine, "note_attachment_chunks") == 1

    def test_delete_unknown_attachment_is_404(self, client: TestClient, auth_headers, sample_note):
        response = client.delete(_url(attachment_id=999999), headers=auth_headers)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Attachment not found"

    def test_delete_under_a_different_note_is_404(self, client: TestClient, auth_headers, second_note, test_db_engine):
        attachment = _uploaded(client, auth_headers)

        response = client.delete(_url(second_note, attachment["id"]), headers=auth_headers)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Attachment not found"
        assert _attachment_count(test_db_engine) == 1

    def test_delete_under_unknown_note_is_note_404(self, client: TestClient, auth_headers, sample_note):
        attachment = _uploaded(client, auth_headers)

        response = client.delete(_url("missing-note", attachment["id"]), headers=auth_headers)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == "Note not found"


ROUTES = [
    ("GET", _url()),
    ("GET", _url(attachment_id=1)),
    ("DELETE", _url(attachment_id=1)),
]


class TestAuthAndIsolation:
    @pytest.mark.parametrize(("method", "url"), ROUTES)
    def test_every_route_requires_credentials(self, client: TestClient, sample_note, method: str, url: str):
        response = client.request(method, url)

        assert response.status_code == status.HTTP_401_UNAUTHORIZED

    def test_other_user_gets_the_same_404_on_every_route(
        self, client: TestClient, auth_headers, sample_note, other_user_headers, test_db_engine
    ):
        attachment = _uploaded(client, auth_headers)
        attachment_url = _url(attachment_id=attachment["id"])
        unknown_note = _url("missing-note")

        responses = [
            client.get(_url(), headers=other_user_headers),
            _upload(client, other_user_headers),
            client.get(attachment_url, headers=other_user_headers),
            client.delete(attachment_url, headers=other_user_headers),
        ]
        missing = client.get(unknown_note, headers=other_user_headers)

        for response in responses:
            assert response.status_code == status.HTTP_404_NOT_FOUND
            assert response.json()["detail"] == missing.json()["detail"] == "Note not found"
        assert _attachment_count(test_db_engine) == 1

    def test_attachment_id_under_the_other_users_own_note_is_404(
        self, client: TestClient, auth_headers, sample_note, other_user_headers
    ):
        attachment = _uploaded(client, auth_headers)

        get = client.get(_url("other-note-1", attachment["id"]), headers=other_user_headers)
        delete = client.delete(_url("other-note-1", attachment["id"]), headers=other_user_headers)

        assert get.status_code == delete.status_code == status.HTTP_404_NOT_FOUND
        assert get.json()["detail"] == delete.json()["detail"] == "Attachment not found"


class TestCascadeAndNoteContract:
    def test_deleting_the_note_removes_its_attachments(
        self, client: TestClient, auth_headers, sample_note, second_note, test_db_engine
    ):
        _uploaded(client, auth_headers)
        _uploaded(client, auth_headers, filename="b.txt", data=b"b")
        _uploaded(client, auth_headers, filename="c.txt", data=b"c", note_id=second_note)

        response = client.delete(f"/api/notes/{NOTE_ID}", headers=auth_headers)

        assert response.status_code == status.HTTP_200_OK
        assert _attachment_count(test_db_engine) == 1
        assert _attachment_count(test_db_engine, "note_attachment_chunks") == 1

    def test_deleting_the_account_removes_its_attachments(
        self, client: TestClient, auth_headers, sample_note, sample_user_data, test_db_engine
    ):
        _uploaded(client, auth_headers)

        response = client.request(
            "DELETE",
            "/api/settings/delete-account",
            headers=auth_headers,
            json={"password": sample_user_data["password"]},
        )

        assert response.status_code == status.HTTP_200_OK
        assert _attachment_count(test_db_engine) == 0
        assert _attachment_count(test_db_engine, "note_attachment_chunks") == 0

    def test_note_responses_are_unchanged_by_attachments(self, client: TestClient, auth_headers, sample_note):
        _uploaded(client, auth_headers)
        note_keys = {"id", "title", "content", "tags", "createdAt", "updatedAt"}

        listed = client.get("/api/notes/", headers=auth_headers)
        single = client.get(f"/api/notes/{NOTE_ID}", headers=auth_headers)
        updated = client.put(f"/api/notes/{NOTE_ID}", headers=auth_headers, json={"content": "# Changed\n\nBody"})
        created = client.post("/api/notes/", headers=auth_headers, json={"title": "New note", "content": "# New note"})
        deleted = client.delete(f"/api/notes/{NOTE_ID}", headers=auth_headers)

        assert listed.status_code == single.status_code == updated.status_code == status.HTTP_200_OK
        assert created.status_code == status.HTTP_200_OK
        assert [set(note) for note in listed.json()] == [note_keys]
        assert set(single.json()) == note_keys
        assert set(updated.json()) == note_keys
        assert set(created.json()) == note_keys
        assert deleted.json() == {"message": "Note deleted successfully", "deleted_id": NOTE_ID}
