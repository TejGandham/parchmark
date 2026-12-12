"""
Integration tests for the note_attachments Alembic migration.

Covers a brownfield DB stamped at the parent revision (note_attachments and
note_attachment_chunks created with the same schema create_all produces, CHECK
and ON DELETE CASCADE enforced, downgrade drops both) and a fresh DB where
create_all already produced the schema (upgrade is a no-op).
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
_CHUNK_TABLE = "note_attachment_chunks"
_TABLES = (_TABLE, _CHUNK_TABLE)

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


def _table_schema(inspector: sa.Inspector, table: str) -> dict[str, list[tuple]]:
    return {
        "columns": sorted(
            (c["name"], str(c["type"]), c["nullable"], c.get("default")) for c in inspector.get_columns(table)
        ),
        "primary_key": [tuple(inspector.get_pk_constraint(table)["constrained_columns"])],
        "indexes": sorted((i["name"], tuple(i["column_names"]), i["unique"]) for i in inspector.get_indexes(table)),
        "unique": sorted((u["name"], tuple(u["column_names"])) for u in inspector.get_unique_constraints(table)),
        "checks": sorted((c["name"], c["sqltext"]) for c in inspector.get_check_constraints(table)),
        "foreign_keys": sorted(
            (f["name"], tuple(f["constrained_columns"]), f["referred_table"], f["options"].get("ondelete"))
            for f in inspector.get_foreign_keys(table)
        ),
    }


def _attachment_schema(engine: Engine) -> dict[str, dict[str, list[tuple]]]:
    """Columns, keys, indexes and constraints of both attachment tables, in a comparable form."""
    inspector = sa.inspect(engine)
    return {table: _table_schema(inspector, table) for table in _TABLES}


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


def _insert_attachment(conn: sa.Connection, note_id: str = "note-1", size: int = 3, received: int | None = None) -> int:
    """Insert an attachment row (finished unless ``received`` says otherwise); return its id."""
    return conn.execute(
        text(
            "INSERT INTO note_attachments (note_id, filename, content_type, size_bytes, received_bytes) "
            "VALUES (:note_id, 'a.pdf', 'application/pdf', :size, :received) RETURNING id"
        ),
        {"note_id": note_id, "size": size, "received": size if received is None else received},
    ).scalar_one()


def _insert_chunk(conn: sa.Connection, attachment_id: int, seq: int = 0, data: bytes = b"abc") -> None:
    conn.execute(
        text("INSERT INTO note_attachment_chunks (attachment_id, seq, data) VALUES (:id, :seq, :data)"),
        {"id": attachment_id, "seq": seq, "data": data},
    )


def test_upgrade_matches_the_create_all_schema(brownfield: tuple[Engine, Config]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)
    migrated = _attachment_schema(engine)

    _reset_schema(engine)
    Base.metadata.create_all(bind=engine)

    assert migrated == _attachment_schema(engine)
    attachments, chunks = migrated[_TABLE], migrated[_CHUNK_TABLE]
    assert ("note_id",) in {index[1] for index in attachments["indexes"]}
    assert [fk[1:] for fk in attachments["foreign_keys"]] == [(("note_id",), "notes", "CASCADE")]
    assert ("size_bytes", "BIGINT", False, None) in attachments["columns"]
    assert ("received_bytes", "BIGINT", False, "'0'::bigint") in attachments["columns"]
    assert ("upload_metadata", "TEXT", True, None) in attachments["columns"]
    assert "data" not in {column[0] for column in attachments["columns"]}
    assert chunks["primary_key"] == [("attachment_id", "seq")]
    assert [fk[1:] for fk in chunks["foreign_keys"]] == [(("attachment_id",), _TABLE, "CASCADE")]
    assert ("data", "BYTEA", False, None) in chunks["columns"]


def test_head_is_the_single_head(alembic_cfg: Config):
    from alembic.script import ScriptDirectory

    assert ScriptDirectory.from_config(alembic_cfg).get_heads() == [_HEAD_REVISION]


@pytest.mark.parametrize(
    ("note_id", "size", "received"),
    [("note-1", 0, 0), ("note-1", -1, -1), ("no-such-note", 3, 3), ("note-1", 3, 4), ("note-1", 3, -1)],
    ids=["size-zero", "size-negative", "dangling-note", "received-more-than-size", "received-negative"],
)
def test_constraints_reject_invalid_rows(brownfield: tuple[Engine, Config], note_id: str, size: int, received: int):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)
    with engine.begin() as conn:
        _seed_note(conn)

    with pytest.raises(IntegrityError):
        with engine.begin() as conn:
            _insert_attachment(conn, note_id=note_id, size=size, received=received)


def test_an_unfinished_upload_is_a_valid_row(brownfield: tuple[Engine, Config]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)

    with engine.begin() as conn:
        _seed_note(conn)
        conn.execute(
            text(
                "INSERT INTO note_attachments (note_id, filename, content_type, size_bytes) "
                "VALUES ('note-1', 'a.pdf', 'application/pdf', 3)"
            )
        )
        received = conn.execute(text("SELECT received_bytes FROM note_attachments")).scalar_one()

    assert received == 0


@pytest.mark.parametrize("chunk", [(999999, 0), (None, 0)], ids=["dangling-attachment", "same-position-twice"])
def test_chunk_constraints_reject_invalid_rows(brownfield: tuple[Engine, Config], chunk: tuple[int | None, int]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)
    with engine.begin() as conn:
        _seed_note(conn)
        attachment_id = _insert_attachment(conn)
        _insert_chunk(conn, attachment_id, seq=0)

    with pytest.raises(IntegrityError):
        with engine.begin() as conn:
            _insert_chunk(conn, chunk[0] or attachment_id, seq=chunk[1])


def test_deleting_a_note_cascades_to_its_attachments(brownfield: tuple[Engine, Config]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)
    with engine.begin() as conn:
        _seed_note(conn, "note-1")
        _seed_note(conn, "note-2")
        _insert_chunk(conn, _insert_attachment(conn, "note-1"))
        _insert_chunk(conn, _insert_attachment(conn, "note-1"))
        kept = _insert_attachment(conn, "note-2")
        _insert_chunk(conn, kept)

    with engine.begin() as conn:
        conn.execute(text("DELETE FROM notes WHERE id = 'note-1'"))
        remaining = conn.execute(text("SELECT note_id FROM note_attachments")).scalars().all()
        remaining_chunks = conn.execute(text("SELECT attachment_id FROM note_attachment_chunks")).scalars().all()

    assert remaining == ["note-2"]
    assert remaining_chunks == [kept]


def test_deleting_an_attachment_cascades_to_its_chunks(brownfield: tuple[Engine, Config]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)
    with engine.begin() as conn:
        _seed_note(conn)
        dropped = _insert_attachment(conn)
        _insert_chunk(conn, dropped, seq=0)
        _insert_chunk(conn, dropped, seq=1)
        kept = _insert_attachment(conn)
        _insert_chunk(conn, kept)

    with engine.begin() as conn:
        conn.execute(text("DELETE FROM note_attachments WHERE id = :id"), {"id": dropped})
        remaining_chunks = conn.execute(text("SELECT attachment_id FROM note_attachment_chunks")).scalars().all()

    assert remaining_chunks == [kept]


def test_downgrade_drops_both_tables(brownfield: tuple[Engine, Config]):
    engine, alembic_cfg = brownfield
    command.upgrade(alembic_cfg, _HEAD_REVISION)

    command.downgrade(alembic_cfg, _PARENT_REVISION)
    command.downgrade(alembic_cfg, _PARENT_REVISION)  # already at parent: must not raise

    tables = sa.inspect(engine).get_table_names()
    assert not set(_TABLES) & set(tables)
    assert "notes" in tables


def test_upgrade_is_noop_after_create_all(engine: Engine, alembic_cfg: Config):
    Base.metadata.create_all(bind=engine)
    expected = _attachment_schema(engine)
    command.stamp(alembic_cfg, _PARENT_REVISION)

    command.upgrade(alembic_cfg, _HEAD_REVISION)

    assert _attachment_schema(engine) == expected


def test_upgrade_is_noop_on_empty_database(engine: Engine, alembic_cfg: Config):
    command.stamp(alembic_cfg, _PARENT_REVISION)

    command.upgrade(alembic_cfg, _HEAD_REVISION)

    assert not set(_TABLES) & set(sa.inspect(engine).get_table_names())


def test_importing_any_model_registers_the_attachment_tables():
    """Standalone create_all/drop_all callers (seed --reset) only import app.models.models.

    Runs in a fresh interpreter: this test process has already imported app.main.
    """
    script = (
        "import app.models.models\n"
        "from app.database.database import Base\n"
        f"assert set({_TABLES!r}) <= set(Base.metadata.tables), sorted(Base.metadata.tables)\n"
    )

    result = subprocess.run([sys.executable, "-c", script], cwd=_BACKEND_ROOT, capture_output=True, text=True)

    assert result.returncode == 0, result.stderr
