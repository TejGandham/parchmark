"""Tests for ``scripts/manage_users.py`` against the testcontainer PostgreSQL database."""

from types import ModuleType

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.auth import get_password_hash, verify_password
from app.models.models import Note, User
from tests.integration.scripts.conftest import load_script


@pytest.fixture
def manage_users() -> ModuleType:
    return load_script("manage_users")


def _password_hash(engine, username: str) -> str | None:
    """Read a user's stored hash over a separate connection, so only committed state is seen."""
    with engine.connect() as conn:
        return conn.execute(
            text("SELECT password_hash FROM users WHERE username = :u"), {"u": username}
        ).scalar_one_or_none()


def _count(engine, sql: str, **params: object) -> int:
    with engine.connect() as conn:
        return int(conn.execute(text(sql), params).scalar_one())


async def _add_user(db: AsyncSession, username: str, password: str = "oldpass123") -> User:
    user = User(username=username, password_hash=get_password_hash(password))
    db.add(user)
    await db.commit()
    return user


async def test_create_user_creates_and_commits(manage_users, test_db_session, test_db_engine, capsys):
    await manage_users.create_user(test_db_session, "alice", "s3cret-pass")

    assert capsys.readouterr().out == "User 'alice' created successfully.\n"
    stored = _password_hash(test_db_engine, "alice")
    assert stored is not None
    assert verify_password("s3cret-pass", stored)


async def test_create_user_reports_existing_user(manage_users, test_db_session, test_db_engine, capsys):
    await _add_user(test_db_session, "alice")

    await manage_users.create_user(test_db_session, "alice", "other-pass")

    assert capsys.readouterr().out == "Error: User 'alice' already exists.\n"
    assert _count(test_db_engine, "SELECT count(*) FROM users WHERE username = 'alice'") == 1


async def test_update_password_changes_stored_hash(manage_users, test_db_session, test_db_engine, capsys):
    await _add_user(test_db_session, "alice", "oldpass123")

    await manage_users.update_password(test_db_session, "alice", "newpass456")

    assert capsys.readouterr().out == "Password for user 'alice' updated successfully.\n"
    stored = _password_hash(test_db_engine, "alice")
    assert stored is not None
    assert verify_password("newpass456", stored)
    assert not verify_password("oldpass123", stored)


async def test_update_password_reports_missing_user(manage_users, test_db_session, capsys):
    await manage_users.update_password(test_db_session, "ghost", "newpass456")

    assert capsys.readouterr().out == "Error: User 'ghost' not found.\n"


async def test_delete_user_removes_user_and_their_notes(manage_users, test_db_session, test_db_engine, capsys):
    user = await _add_user(test_db_session, "alice")
    test_db_session.add(Note(id="note-alice-1", user_id=user.id, title="Hi", content="# Hi"))
    await test_db_session.commit()
    test_db_session.expunge_all()

    await manage_users.delete_user(test_db_session, "alice")

    assert capsys.readouterr().out == "User 'alice' deleted successfully.\n"
    assert _count(test_db_engine, "SELECT count(*) FROM users WHERE username = 'alice'") == 0
    assert _count(test_db_engine, "SELECT count(*) FROM notes WHERE id = 'note-alice-1'") == 0


async def test_delete_user_reports_missing_user(manage_users, test_db_session, capsys):
    await manage_users.delete_user(test_db_session, "ghost")

    assert capsys.readouterr().out == "Error: User 'ghost' not found.\n"


async def test_list_users_prints_each_user(manage_users, test_db_session, capsys):
    await _add_user(test_db_session, "alice")
    await _add_user(test_db_session, "bob")

    await manage_users.list_users(test_db_session)

    lines = capsys.readouterr().out.splitlines()
    assert lines[:4] == [
        "",
        "Total users: 2",
        "",
        f"{'Username':<20} {'Created At':<25}",
    ]
    assert lines[4] == "-" * 45
    rows = lines[5:]
    assert len(rows) == 2
    assert sorted(row.split()[0] for row in rows) == ["alice", "bob"]


async def test_list_users_reports_empty_table(manage_users, test_db_session, capsys):
    await manage_users.list_users(test_db_session)

    assert capsys.readouterr().out == "No users found.\n"


async def test_list_runs_from_command_line(test_db_session, run_script):
    await _add_user(test_db_session, "alice")

    result = run_script("manage_users.py", "list")

    assert result.returncode == 0, result.stderr
    assert result.stderr == ""
    assert "Total users: 1" in result.stdout
    assert any(line.startswith("alice ") for line in result.stdout.splitlines())


async def test_create_runs_from_command_line(test_db_session, test_db_engine, run_script):
    result = run_script("manage_users.py", "create", "carol", "carol-pass-1")

    assert result.returncode == 0, result.stderr
    assert result.stderr == ""
    assert result.stdout == "User 'carol' created successfully.\n"
    stored = _password_hash(test_db_engine, "carol")
    assert stored is not None
    assert verify_password("carol-pass-1", stored)
