"""Tests for ``scripts/create_test_user.py`` against the testcontainer PostgreSQL database."""

import re
from types import ModuleType

import pytest
from sqlalchemy import text

from app.auth.auth import get_password_hash, verify_password
from app.models.models import User
from tests.integration.scripts.conftest import load_script

CREATED_OUTPUT = re.compile(
    r"\ACreated user 'testuser' with ID: \d+\n"
    r"You can now login with:\n"
    r"  Username: testuser\n"
    r"  Password: testpass123\n\Z"
)


@pytest.fixture
def create_test_user_script() -> ModuleType:
    return load_script("create_test_user")


def _stored_hashes(engine) -> list[str]:
    with engine.connect() as conn:
        return list(conn.execute(text("SELECT password_hash FROM users WHERE username = 'testuser'")).scalars())


async def test_creates_testuser(create_test_user_script, test_db_session, test_db_engine, capsys):
    assert await create_test_user_script.create_test_user(test_db_session) is True

    assert CREATED_OUTPUT.match(capsys.readouterr().out)
    hashes = _stored_hashes(test_db_engine)
    assert len(hashes) == 1
    assert verify_password("testpass123", hashes[0])


async def test_reports_existing_testuser(create_test_user_script, test_db_session, test_db_engine, capsys):
    test_db_session.add(User(username="testuser", password_hash=get_password_hash("whatever1")))
    await test_db_session.commit()

    assert await create_test_user_script.create_test_user(test_db_session) is True

    assert capsys.readouterr().out == "User 'testuser' already exists!\n"
    assert len(_stored_hashes(test_db_engine)) == 1


async def test_runs_from_command_line(test_db_session, test_db_engine, run_script):
    result = run_script("create_test_user.py")

    assert result.returncode == 0, result.stderr
    assert result.stderr == ""
    assert CREATED_OUTPUT.match(result.stdout)
    assert len(_stored_hashes(test_db_engine)) == 1
