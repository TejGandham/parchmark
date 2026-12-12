"""Unit tests for the pure filename, type, header and error-logging helpers of the attachment service."""

import logging

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import DBAPIError, SQLAlchemyError

from app.services.attachment_service import _database_error, clean_filename, content_disposition, content_type_for


@pytest.mark.parametrize(
    ("raw", "clean"),
    [
        ("report.pdf", "report.pdf"),
        ("../../etc/report.pdf", "report.pdf"),
        ("C:\\Users\\me\\report.pdf", "report.pdf"),
        ("mixed/path\\to/report.pdf", "report.pdf"),
        ("  spaced name.pdf  ", "spaced name.pdf"),
        ("ctl\x00\x1f\x7fname.pdf", "ctlname.pdf"),
        ("tab\tand\nnewline.txt", "tabandnewline.txt"),
        ("résumé.pdf", "résumé.pdf"),
    ],
)
def test_clean_filename(raw: str, clean: str):
    assert clean_filename(raw) == clean


@pytest.mark.parametrize("raw", [None, "", "   ", "folder/", "a\\b\\", "\x01\x02", " \x7f "])
def test_blank_filename_is_rejected(raw: str | None):
    with pytest.raises(HTTPException) as exc:
        clean_filename(raw)

    assert exc.value.status_code == 400
    assert exc.value.detail == "Filename is required"


def test_filename_longer_than_255_is_rejected():
    assert clean_filename("a" * 251 + ".pdf") == "a" * 251 + ".pdf"
    with pytest.raises(HTTPException) as exc:
        clean_filename("a" * 252 + ".pdf")

    assert exc.value.status_code == 400
    assert exc.value.detail == "Filename is too long"


@pytest.mark.parametrize(
    ("filename", "content_type"),
    [
        ("a.pdf", "application/pdf"),
        ("A.PDF", "application/pdf"),
        ("a.doc", "application/msword"),
        ("a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        ("a.xls", "application/vnd.ms-excel"),
        ("a.ppt", "application/vnd.ms-powerpoint"),
        ("a.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
        ("a.odt", "application/vnd.oasis.opendocument.text"),
        ("a.ods", "application/vnd.oasis.opendocument.spreadsheet"),
        ("a.odp", "application/vnd.oasis.opendocument.presentation"),
        ("a.rtf", "application/rtf"),
        ("a.7z", "application/x-7z-compressed"),
        ("a.tar", "application/x-tar"),
        ("a.tar.gz", "application/gzip"),
        ("a.png", "image/png"),
        ("a.jpg", "image/jpeg"),
        ("a.gif", "image/gif"),
    ],
)
def test_allowed_types(filename: str, content_type: str):
    assert content_type_for(filename) == content_type


@pytest.mark.parametrize("filename", ["a.html", "a.HTM", "a.svg", "a.js", "a.exe", "noext", "dot.", ".pdf.html"])
def test_disallowed_types(filename: str):
    with pytest.raises(HTTPException) as exc:
        content_type_for(filename)

    assert exc.value.status_code == 415
    assert exc.value.detail == "File type not allowed"


@pytest.mark.parametrize(
    ("filename", "header"),
    [
        ("report.pdf", "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf"),
        ('a"b\\c.txt', "attachment; filename=\"a_b_c.txt\"; filename*=UTF-8''a%22b%5Cc.txt"),
        ("ü 文.pdf", "attachment; filename=\"_ _.pdf\"; filename*=UTF-8''%C3%BC%20%E6%96%87.pdf"),
        ("a;b=c.txt", "attachment; filename=\"a;b=c.txt\"; filename*=UTF-8''a%3Bb%3Dc.txt"),
    ],
)
def test_content_disposition(filename: str, header: str):
    assert content_disposition(filename) == header


class _FakeDriverError(Exception):
    sqlstate = "23514"


def test_database_error_logs_no_statement_or_bound_values(caplog: pytest.LogCaptureFixture):
    """A failed INSERT carries the filename and file bytes as parameters; neither may reach the log."""
    error = DBAPIError(
        "INSERT INTO note_attachments (filename, data) VALUES ($1, $2)",
        ("private-report.pdf", b"private-file-bytes"),
        _FakeDriverError("new row violates check constraint: Failing row contains (private-report.pdf)"),
    )

    with caplog.at_level(logging.ERROR, logger="app.services.attachment_service"):
        exc = _database_error("store attachment on note note-1", error)

    assert (exc.status_code, exc.detail) == (500, "Database error")
    assert "Failed to store attachment on note note-1: DBAPIError (SQLSTATE 23514)" in caplog.text
    assert "private-report.pdf" not in caplog.text
    assert "private-file-bytes" not in caplog.text
    assert "INSERT INTO" not in caplog.text


def test_database_error_without_a_driver_error_logs_the_type_only(caplog: pytest.LogCaptureFixture):
    with caplog.at_level(logging.ERROR, logger="app.services.attachment_service"):
        _database_error("delete attachment 7", SQLAlchemyError("connection details"))

    assert "Failed to delete attachment 7: SQLAlchemyError" in caplog.text
    assert "connection details" not in caplog.text
    assert "SQLSTATE" not in caplog.text
