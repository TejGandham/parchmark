"""The nginx in front of the API (ui/nginx.http.conf) lets large request bodies through on the attachment upload route only."""

import re
from pathlib import Path

from app.attachment_settings import HARD_MAX_FILE_MB

_NGINX_CONF = Path(__file__).resolve().parents[3] / "ui" / "nginx.http.conf"


def _locations() -> dict[str, str]:
    """Map each location's matcher (the text between ``location`` and ``{``) to its body."""
    return {
        match.group(1).strip(): match.group(2)
        for match in re.finditer(r"location\s+([^{]+)\{([^}]*)\}", _NGINX_CONF.read_text())
    }


def _upload_location() -> tuple[str, str]:
    """Return the pattern and body of the one regex location that covers attachment uploads."""
    uploads = [(matcher, body) for matcher, body in _locations().items() if "attachments" in matcher]
    assert len(uploads) == 1
    matcher, body = uploads[0]
    assert matcher.startswith("~ ")
    return matcher.removeprefix("~ ").strip(), body


def test_the_upload_route_accepts_a_file_of_the_hard_maximum_size():
    """The body limit is the largest file the setting can allow, plus room for the multipart envelope."""
    _, body = _upload_location()

    match = re.search(r"client_max_body_size\s+(\d+)m;", body)

    assert match is not None
    assert int(match.group(1)) == HARD_MAX_FILE_MB + 2


def test_the_upload_location_matches_only_the_attachments_collection():
    pattern, _ = _upload_location()

    assert re.search(pattern, "/api/notes/abc-123/attachments")
    assert not re.search(pattern, "/api/notes/abc-123")
    assert not re.search(pattern, "/api/notes/abc-123/attachments/7")
    assert not re.search(pattern, "/api/notes/a/b/attachments")
    assert not re.search(pattern, "/api/artifacts/abc-123/attachments")


def test_every_other_api_route_keeps_the_default_body_limit():
    """Note and artifact content have no length limit of their own, so the nginx default of 1m is their cap."""
    locations = _locations()

    assert "client_max_body_size" not in locations["/api/"]
    assert _NGINX_CONF.read_text().count("client_max_body_size") == 1
