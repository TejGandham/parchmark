"""
Note attachment limits read from the environment at import.

ATTACHMENT_MAX_FILE_MB is the largest file a note may carry, in whole megabytes
(1 MB = 1024 * 1024 bytes). ATTACHMENT_MAX_FILES_PER_NOTE is the most files one
note may hold. Both are optional: an unset or empty variable takes the default.
The process refuses to start when a value is not a positive whole number, or
when the file size is above HARD_MAX_FILE_MB.

HARD_MAX_FILE_MB is the largest size this storage has been run at. A file's
size does not change how much memory a transfer needs: uploads and downloads
move through the process one chunk at a time (see
app.services.attachment_upload_service). What grows with it is the database,
its backups, and the memory of the browser, which holds a download whole before
saving it.

The service reads MAX_FILE_MB and MAX_FILES_PER_NOTE from this module on every
request, so a test can patch them here.
"""

import os

DEFAULT_MAX_FILE_MB = 50
HARD_MAX_FILE_MB = 1024
DEFAULT_MAX_FILES_PER_NOTE = 20


def _positive_int(name: str, default: int, maximum: int | None = None) -> int:
    """Return the variable as a positive whole number, or the default when it is unset or empty.

    Raises:
        ValueError: if the value is not a whole number, is below 1, or is above ``maximum``.
    """
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    if not raw.isascii() or not raw.isdigit() or int(raw) < 1:
        raise ValueError(f"{name} must be a positive whole number; got {raw!r}")
    value = int(raw)
    if maximum is not None and value > maximum:
        raise ValueError(f"{name} must be at most {maximum}; got {value}")
    return value


MAX_FILE_MB: int = _positive_int("ATTACHMENT_MAX_FILE_MB", DEFAULT_MAX_FILE_MB, HARD_MAX_FILE_MB)
MAX_FILES_PER_NOTE: int = _positive_int("ATTACHMENT_MAX_FILES_PER_NOTE", DEFAULT_MAX_FILES_PER_NOTE)
