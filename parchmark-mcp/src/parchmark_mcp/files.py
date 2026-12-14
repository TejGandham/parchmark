"""The one local folder the server reads uploads from and writes downloads to.

PARCHMARK_FILES_DIR names it. Without it, upload and download refuse; nothing
outside it is read or written.
"""

import os
from pathlib import Path

from fastmcp.exceptions import ToolError

FILES_DIR_ENV = "PARCHMARK_FILES_DIR"


def files_dir() -> Path:
    """Return the resolved folder named by PARCHMARK_FILES_DIR, or refuse."""
    raw = os.environ.get(FILES_DIR_ENV, "")
    if not raw:
        raise ToolError(f"{FILES_DIR_ENV} is not set; upload and download work only inside the folder it names")
    folder = Path(raw).expanduser()
    if not folder.is_dir():
        raise ToolError(f"{FILES_DIR_ENV} ({raw}) is not an existing directory")
    return folder.resolve(strict=True)


def resolve_upload_path(file_path: str) -> Path:
    """Resolve a file to upload; it must be a regular file inside the folder once symlinks are followed.

    A relative path is taken relative to the folder; an absolute path is allowed.
    """
    folder = files_dir()
    if not file_path:
        raise ToolError("file_path is empty")
    candidate = folder / file_path
    try:
        # Containment is checked before existence, so nothing is said about files outside the folder.
        if not candidate.resolve().is_relative_to(folder):
            raise ToolError(f"{file_path} is outside {FILES_DIR_ENV} ({folder})")
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError:
        raise ToolError(f"File not found: {file_path}") from None
    except (OSError, RuntimeError) as error:
        raise ToolError(f"Cannot resolve {file_path}: {error}") from None
    if not resolved.is_relative_to(folder):
        raise ToolError(f"{file_path} is outside {FILES_DIR_ENV} ({folder})")
    if not resolved.is_file():
        raise ToolError(f"{file_path} is not a regular file")
    return resolved


def download_destination(name: str) -> Path:
    """Return where a download named ``name`` goes: directly inside the folder, never over an existing entry."""
    folder = files_dir()
    file_name = Path(name).name
    if file_name in ("", ".", ".."):
        raise ToolError(f"{name!r} has no file name to save the download under")
    destination = folder / file_name
    if os.path.lexists(destination):
        raise ToolError(f"{destination} already exists; download never overwrites a file")
    return destination
