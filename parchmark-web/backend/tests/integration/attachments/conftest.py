"""Fixtures shared by the attachment tests."""

from datetime import timedelta

import pytest
from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.auth import create_access_token, get_password_hash
from app.models.models import Note, User


@pytest.fixture
async def other_user_headers(test_db_session: AsyncSession) -> dict[str, str]:
    """Bearer headers for a second user who owns note other-note-1."""
    user = User(username="otheruser", password_hash=get_password_hash("otherpass123"))
    test_db_session.add(user)
    await test_db_session.commit()
    test_db_session.add(Note(id="other-note-1", user_id=user.id, title="Other", content="# Other"))
    await test_db_session.commit()
    token = create_access_token(data={"sub": "otheruser"}, expires_delta=timedelta(minutes=30))
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def second_note(sample_note: Note, test_db_engine: Engine) -> str:
    """A second note owned by the sample user."""
    with test_db_engine.begin() as conn:
        conn.execute(
            text("INSERT INTO notes (id, user_id, title, content) VALUES ('test-note-2', :uid, 'Two', '# Two')"),
            {"uid": sample_note.user_id},
        )
    return "test-note-2"
