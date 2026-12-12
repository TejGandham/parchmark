import asyncio

import app.main as main_module
from app.database.database import AsyncSessionLocal
from app.main import app, lifespan


async def test_lifespan_runs_the_expired_upload_sweep_and_stops_it_before_the_engine_closes(monkeypatch):
    events: list[object] = []

    async def fake_sweep(session_factory):
        events.append(("sweep-start", session_factory))
        try:
            await asyncio.Event().wait()
        finally:
            events.append("sweep-stop")

    class FakeListener:
        async def start(self):
            return None

        async def stop(self):
            return None

    class FakeStreamManager:
        def open(self):
            return None

        async def close_all(self):
            return None

    class FakeEngine:
        async def dispose(self):
            events.append("engine-dispose")

    async def fake_init_database():
        return True

    async def fake_oidc_close():
        return None

    monkeypatch.setattr("app.main.init_database", fake_init_database)
    monkeypatch.setattr("app.main.create_note_event_listener", lambda: FakeListener())
    monkeypatch.setattr(main_module, "note_event_stream_manager", FakeStreamManager())
    monkeypatch.setattr("app.main.oidc_validator.close", fake_oidc_close)
    monkeypatch.setattr(main_module, "async_engine", FakeEngine())
    monkeypatch.setattr(main_module, "sweep_expired_uploads", fake_sweep, raising=False)

    async with lifespan(app):
        await asyncio.sleep(0)
        assert events == [("sweep-start", AsyncSessionLocal)]

    assert events == [("sweep-start", AsyncSessionLocal), "sweep-stop", "engine-dispose"]
