"""Tests for the local folder rule: uploads are read from, and downloads written to, PARCHMARK_FILES_DIR only."""

from pathlib import Path

import pytest
from fastmcp.exceptions import ToolError

from parchmark_mcp.files import FILES_DIR_ENV, download_destination, files_dir, resolve_upload_path


@pytest.fixture
def folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A real folder named by PARCHMARK_FILES_DIR, with one file in it."""
    folder = tmp_path / "files"
    folder.mkdir()
    (folder / "report.pdf").write_bytes(b"%PDF")
    monkeypatch.setenv(FILES_DIR_ENV, str(folder))
    return folder


@pytest.mark.parametrize("value", [None, ""])
def test_unset_variable_refuses(value: str | None, monkeypatch: pytest.MonkeyPatch) -> None:
    """Without the variable there is no folder, and the error names the variable."""
    if value is None:
        monkeypatch.delenv(FILES_DIR_ENV, raising=False)
    else:
        monkeypatch.setenv(FILES_DIR_ENV, value)

    with pytest.raises(ToolError, match=FILES_DIR_ENV):
        resolve_upload_path("report.pdf")
    with pytest.raises(ToolError, match=FILES_DIR_ENV):
        download_destination("report.pdf")


def test_missing_folder_refuses(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A variable that names no existing directory is refused."""
    monkeypatch.setenv(FILES_DIR_ENV, str(tmp_path / "absent"))
    with pytest.raises(ToolError, match="not an existing directory"):
        files_dir()


def test_folder_that_is_a_file_refuses(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A variable that names a regular file is refused."""
    target = tmp_path / "plain"
    target.write_text("x")
    monkeypatch.setenv(FILES_DIR_ENV, str(target))
    with pytest.raises(ToolError, match="not an existing directory"):
        files_dir()


def test_relative_upload_path_is_inside_folder(folder: Path) -> None:
    """A relative path is read relative to the folder and comes back resolved."""
    assert resolve_upload_path("report.pdf") == (folder / "report.pdf").resolve()


def test_absolute_upload_path_inside_folder_is_allowed(folder: Path) -> None:
    """An absolute path that lands inside the folder is allowed."""
    assert resolve_upload_path(str(folder / "report.pdf")) == (folder / "report.pdf").resolve()


def test_dot_dot_escape_refuses(folder: Path) -> None:
    """A path that climbs out of the folder with .. is refused, even when the file exists."""
    (folder.parent / "secret.txt").write_text("secret")
    with pytest.raises(ToolError, match="outside"):
        resolve_upload_path("../secret.txt")


def test_absolute_path_outside_refuses(folder: Path) -> None:
    """An absolute path outside the folder is refused."""
    outside = folder.parent / "secret.txt"
    outside.write_text("secret")
    with pytest.raises(ToolError, match="outside"):
        resolve_upload_path(str(outside))


def test_sibling_with_shared_prefix_refuses(folder: Path) -> None:
    """A sibling folder whose name starts with the folder's name is still outside."""
    sibling = folder.parent / "files-evil"
    sibling.mkdir()
    (sibling / "x.txt").write_text("x")
    with pytest.raises(ToolError, match="outside"):
        resolve_upload_path(str(sibling / "x.txt"))


def test_symlink_escape_refuses(folder: Path) -> None:
    """A symlink inside the folder that points outside is refused."""
    outside = folder.parent / "secret.txt"
    outside.write_text("secret")
    (folder / "link.txt").symlink_to(outside)
    with pytest.raises(ToolError, match="outside"):
        resolve_upload_path("link.txt")


def test_symlink_inside_folder_is_followed(folder: Path) -> None:
    """A symlink that stays inside the folder resolves to its target."""
    (folder / "alias.pdf").symlink_to(folder / "report.pdf")
    assert resolve_upload_path("alias.pdf") == (folder / "report.pdf").resolve()


def test_directory_refuses(folder: Path) -> None:
    """A directory is not a file to upload."""
    (folder / "sub").mkdir()
    with pytest.raises(ToolError, match="not a regular file"):
        resolve_upload_path("sub")


def test_missing_file_refuses(folder: Path) -> None:
    """A file that does not exist is refused with a clear message."""
    with pytest.raises(ToolError, match="not found"):
        resolve_upload_path("absent.pdf")


def test_download_destination_is_directly_in_folder(folder: Path) -> None:
    """The destination is the folder plus the bare file name, absolute."""
    destination = download_destination("notes.txt")
    assert destination == folder.resolve() / "notes.txt"
    assert destination.is_absolute()


@pytest.mark.parametrize("name", ["../escape.txt", "/etc/escape.txt", "sub/dir/escape.txt"])
def test_download_name_with_a_path_keeps_only_the_name(folder: Path, name: str) -> None:
    """Any path in the name is dropped; the file always lands directly in the folder."""
    assert download_destination(name) == folder.resolve() / "escape.txt"


@pytest.mark.parametrize("name", ["", ".", "..", "sub/..", "/"])
def test_download_name_without_a_file_name_refuses(folder: Path, name: str) -> None:
    """A name that leaves no file name is refused."""
    with pytest.raises(ToolError, match="file name"):
        download_destination(name)


def test_download_existing_destination_refuses(folder: Path) -> None:
    """An existing file at the destination is never overwritten."""
    with pytest.raises(ToolError, match="already exists"):
        download_destination("report.pdf")
    assert (folder / "report.pdf").read_bytes() == b"%PDF"


def test_download_dangling_symlink_destination_refuses(folder: Path) -> None:
    """A symlink at the destination name, even one pointing nowhere, counts as existing."""
    (folder / "dangling.txt").symlink_to(folder.parent / "nowhere.txt")
    with pytest.raises(ToolError, match="already exists"):
        download_destination("dangling.txt")
