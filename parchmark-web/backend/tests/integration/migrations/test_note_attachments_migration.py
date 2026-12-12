"""
Integration tests for the note_attachments Alembic migration.

Covers a brownfield DB stamped at the parent revision (table created with the
same schema create_all produces, CHECK and ON DELETE CASCADE enforced,
downgrade drops it) and a fresh DB where create_all already produced the
schema (upgrade is a no-op).
"""

import os
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import IntegrityError
from testcontainers.community.postgres import PostgresContainer

from app.database.database import Base

_BACKEND_ROOT = Path(__file__).parents[3]
_ALEMBIC_INI = _BACKEND_ROOT / "alembic.ini"
_PARENT_REVISION = "7dc2de38f032"
_HEAD_REVISION = "c4e8a1f2b7d9"
_TABLE = "note_attachments"

# Tables at 7dc2de38f032 that this revision depends on: users and notes (note_tags shows a sibling cascade).
_PARENT_SCHEMA_SQL = """
CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    username VARCHAR(50) UNIQUE NOT NULL,
    password_hash VARCHAR(255),
    email VARCHAR(255),
    oidc_sub VARCHAR(255) UNIQUE,
    auth_provider VARCHAR(50) NOT NULL DEFAULT 'local',
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
    CONSTRAINT valid_auth_credentials CHECK (
        (auth_provider = 'local' AND password_hash IS NOT NULL) OR
        (auth_provider = 'oidc' AND oidc_sub IS NOT NULL)
    )
);
CREATE INDEX ix_users_id ON users(id);
CREATE INDEX ix_users_username ON users(username);
CREATE INDEX ix_users_oidc_sub ON users(oidc_sub);

CREATE TABLE notes (
    id VARCHAR(50) PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    title VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
CREATE INDEX ix_notes_id ON notes(id);
CREATE INDEX ix_notes_user_id ON notes(user_id);

CREATE TABLE note_tags (
    id SERIAL PRIMARY KEY,
    note_id VARCHAR(50) NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    tag VARCHAR(64) NOT NULL,
    CONSTRAINT note_tags_tag_not_empty CHECK (length(tag) > 0),
    CONSTRAINT uq_note_tags_note_id_tag UNIQUE (note_id, tag)
);
CREATE INDEX ix_note_tags_id ON note_tags(id);
CREATE INDEX ix_note_tags_note_id ON note_tags(note_id);
CREATE INDEX ix_note_tags_tag ON note_tags(tag);
"""


@pytest.fixture(scope="module")
def migration_container() -> Iterator[str]:
    """One container per module; DATABASE_URL points at it because migrations/env.py reads it."""
    saved_database_url = os.environ.get("DATABASE_URL")
    with PostgresContainer("postgres:17") as pg:
        sync_url = pg.get_connection_url()
        os.environ["DATABASE_URL"] = sync_url
        try:
            yield sync_url
        finally:
            if saved_database_url is None:
                os.environ.pop("DATABASE_URL", None)
            else:
                os.environ["DATABASE_URL"] = saved_database_url


@pytest.fixture
def engine(migration_container: str) -> Iterator[Engine]:
    """An engine on an empty public schema, reset for every test."""
    engine = create_engine(migration_container)
    _reset_schema(engine)
    yield engine
    engine.dispose()


@pytest.fixture
def alembic_cfg(migration_container: str) -> Config:
    alembic_cfg = Config(str(_ALEMBIC_INI))
    alembic_cfg.set_main_option("sqlalchemy.url", migration_container)
    return alembic_cfg


@pytest.fixture
def brownfield(engine: Engine, alembic_cfg: Config) -> tuple[Engine, Config]:
    """A DB at the parent revision, before note_attachments existed."""
    with engine.begin() as conn:
        for statement in _PARENT_SCHEMA_SQL.strip().split(";"):
            sql = statement.strip()
            if sql:
                conn.execute(text(sql))
    command.stamp(alembic_cfg, _PARENT_REVISION)
    return engine, alembic_cfg


def _reset_schema(engine: Engine) -> None:
    with engine.begin() as conn:
        conn.execute(text("DROP SCHEMA public CASCADE"))
        conn.execute(text("CREATE SCHEMA public"))


def _attachment_schema(engine: Engine) -> dict[str, list[tuple]]:
    """Columns, indexes and constraints of note_attachments, in a comparable form."""
    inspector = sa.inspect(engine)
    return {
        "columns": sorted(
            (c["name"], str(c["type"]), c["nullable"], c.get("default")) for c in inspector.get_columns(_TABLE)
        ),
        "indexes": sorted((i["name"], tuple(i["column_names"]), i["unique"]) for i in inspector.get_indexes(_TABLE)),
        "unique": sorted((u["name"], tuple(u["column_names"])) for u in inspector.get_unique_constraints(_TABLE)),
        "checks": sorted((c["name"], c["sqltext"]) for c in inspector.get_check_constraints(_TABLE)),
        "foreign_keys": sorted(
            (f["name"], tuple(f["constrained_columns"]), f["referred_table"], f["options"].get("ondelete"))
            for f in inspector.get_foreign_keys(_TABLE)
        ),
    }


def _seed_note(conn: sa.Connection, note_id: str = "note-1") -> int:
    """Insert a user with one note; return the user id."""
    user_id = conn.execute(
        text("INSERT INTO users (username, password_hash) VALUES (:name, 'hash') RETURNING id"),
        {"name": f"owner-{note_id}"},
    ).scalar_one()
    conn.execute(
        text("INSERT INTO notes (id, user_id, title, content) VALUES (:id, :user_id, 'T', '# T')"),
        {"id": note_id, "user_id": user_id},
    )
    return user_id


def _insert_attachment(conn: sa.Connection, note_id: str = "note-1", size: int = 3, data: bytes = b"abc") -> None:
    conn.execute(
        text(
            "INSERT INTO note_attachments (note_id, filename, content_type, size_bytes, data) "
            "VALUES (:note_id, 'a.pdf', 'application/pdf', :size, :data)"
        ),
        {"note_id": note_id, "size": size, "data": data},
    )


def test_upgrade_matches_the_create_all_schema(brownfield: tuple[Engine, Config]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)
    migrated = _attachment_schema(engine)

    _reset_schema(engine)
    Base.metadata.create_all(bind=engine)

    assert migrated == _attachment_schema(engine)
    assert ("note_id",) in {index[1] for index in migrated["indexes"]}
    assert [fk[1:] for fk in migrated["foreign_keys"]] == [(("note_id",), "notes", "CASCADE")]
    assert ("data", "BYTEA", False, None) in migrated["columns"]


def test_head_is_the_single_head(alembic_cfg: Config):
    from alembic.script import ScriptDirectory

    assert ScriptDirectory.from_config(alembic_cfg).get_heads() == [_HEAD_REVISION]


@pytest.mark.parametrize(
    ("note_id", "size"),
    [("note-1", 0), ("note-1", -1), ("no-such-note", 3)],
    ids=["size-zero", "size-negative", "dangling-note"],
)
def test_constraints_reject_invalid_rows(brownfield: tuple[Engine, Config], note_id: str, size: int):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)
    with engine.begin() as conn:
        _seed_note(conn)

    with pytest.raises(IntegrityError):
        with engine.begin() as conn:
            _insert_attachment(conn, note_id=note_id, size=size)


def test_deleting_a_note_cascades_to_its_attachments(brownfield: tuple[Engine, Config]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)
    with engine.begin() as conn:
        _seed_note(conn, "note-1")
        _seed_note(conn, "note-2")
        _insert_attachment(conn, "note-1")
        _insert_attachment(conn, "note-1")
        _insert_attachment(conn, "note-2")

    with engine.begin() as conn:
        conn.execute(text("DELETE FROM notes WHERE id = 'note-1'"))
        remaining = conn.execute(text("SELECT note_id FROM note_attachments")).scalars().all()

    assert remaining == ["note-2"]


def test_downgrade_drops_the_table(brownfield: tuple[Engine, Config]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)

    command.downgrade(alembic_cfg, _PARENT_REVISION)
    command.downgrade(alembic_cfg, _PARENT_REVISION)  # already at parent: must not raise

    assert _TABLE not in sa.inspect(engine).get_table_names()
    assert "notes" in sa.inspect(engine).get_table_names()


def test_upgrade_is_noop_after_create_all(engine: Engine, alembic_cfg: Config):
    Base.metadata.create_all(bind=engine)
    expected = _attachment_schema(engine)
    command.stamp(alembic_cfg, _PARENT_REVISION)

    command.upgrade(alembic_cfg, _HEAD_REVISION)

    assert _attachment_schema(engine) == expected


def test_upgrade_is_noop_on_empty_database(engine: Engine, alembic_cfg: Config):
    command.stamp(alembic_cfg, _PARENT_REVISION)

    command.upgrade(alembic_cfg, _HEAD_REVISION)

    assert _TABLE not in sa.inspect(engine).get_table_names()


def test_importing_any_model_registers_note_attachments():
    """Standalone create_all/drop_all callers (seed --reset) only import app.models.models.

    Runs in a fresh interpreter: this test process has already imported app.main.
    """
    script = (
        "import app.models.models\n"
        "from app.database.database import Base\n"
        f"assert {_TABLE!r} in Base.metadata.tables, sorted(Base.metadata.tables)\n"
    )

    result = subprocess.run([sys.executable, "-c", script], cwd=_BACKEND_ROOT, capture_output=True, text=True)

    assert result.returncode == 0, result.stderr
