"""The nginx in front of the API (ui/nginx.http.conf) passes attachment upload bodies through as a stream."""

import re
from pathlib import Path

_UI = Path(__file__).resolve().parents[3] / "ui"
_NGINX_CONF = _UI / "nginx.http.conf"
_UI_SERVICE = _UI / "src" / "services" / "attachments.ts"
_MB = 1024 * 1024


_LOCATION = r"location\s+([^{]+)\{([^}]*)\}"


def _directives() -> str:
    """The config without its comments."""
    return re.sub(r"#.*", "", _NGINX_CONF.read_text())


def _locations() -> dict[str, str]:
    """Map each location's matcher (the text between ``location`` and ``{``) to its body."""
    return {match.group(1).strip(): match.group(2) for match in re.finditer(_LOCATION, _directives())}


def _upload_location() -> tuple[str, str]:
    """Return the pattern and body of the one regex location that covers attachment uploads."""
    uploads = [(matcher, body) for matcher, body in _locations().items() if "attachments" in matcher]
    assert len(uploads) == 1
    matcher, body = uploads[0]
    assert matcher.startswith("~ ")
    return matcher.removeprefix("~ ").strip(), body


def _ui_request_bytes() -> int:
    """The most bytes the UI puts in one upload request (UPLOAD_CHUNK_BYTES in the attachments service)."""
    match = re.search(r"UPLOAD_CHUNK_BYTES\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024\s*;", _UI_SERVICE.read_text())
    assert match is not None
    return int(match.group(1)) * _MB


def test_the_upload_route_takes_one_request_of_the_size_the_ui_sends():
    _, body = _upload_location()

    match = re.search(r"client_max_body_size\s+(\d+)m;", body)

    assert match is not None
    assert int(match.group(1)) * _MB >= 2 * _ui_request_bytes()


def test_upload_bodies_reach_the_backend_as_they_arrive():
    """Buffered, a body would sit in nginx until complete, and a broken connection would lose all of it."""
    _, body = _upload_location()

    assert re.search(r"proxy_request_buffering\s+off;", body)


def test_the_upload_location_matches_only_one_upload():
    pattern, _ = _upload_location()

    assert re.search(pattern, "/api/notes/abc-123/attachments/uploads/7")
    assert not re.search(pattern, "/api/notes/abc-123/attachments/uploads")
    assert not re.search(pattern, "/api/notes/abc-123/attachments")
    assert not re.search(pattern, "/api/notes/abc-123/attachments/7")
    assert not re.search(pattern, "/api/notes/a/b/attachments/uploads/7")
    assert not re.search(pattern, "/api/artifacts/abc-123/attachments/uploads/7")


def test_every_other_api_route_keeps_the_default_body_limit():
    """Note and artifact content have no length limit of their own, so the nginx default of 1m is their cap."""
    locations = _locations()

    assert "client_max_body_size" not in locations["/api/"]
    assert _directives().count("client_max_body_size") == 1


def test_a_backend_failure_on_the_upload_route_reaches_the_client_as_a_5xx():
    """An error page is served by redirecting the request, body and all, to a location with the 1m body
    limit, so a 502 on an upload request would leave nginx as a 413, which the UI does not retry."""
    outside_locations = re.sub(_LOCATION, "", _directives())

    assert "error_page" not in outside_locations
    assert "error_page" not in _upload_location()[1]
