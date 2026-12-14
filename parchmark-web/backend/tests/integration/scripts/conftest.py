"""Helpers for testing the admin scripts in ``scripts/`` against the testcontainer database."""

import importlib.util
import os
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest

BACKEND_ROOT = Path(__file__).resolve().parents[3]
SCRIPTS_DIR = BACKEND_ROOT / "scripts"


def load_script(name: str) -> ModuleType:
    """Import ``scripts/<name>.py`` as a module without running its entry point."""
    spec = importlib.util.spec_from_file_location(f"admin_script_{name}", SCRIPTS_DIR / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def run_script(test_db_engine):
    """Run a script the way the runbook does: ``python scripts/<file> ...`` from the backend directory."""
    database_url = test_db_engine.url.render_as_string(hide_password=False)

    def _run(script: str, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, f"scripts/{script}", *args],
            cwd=BACKEND_ROOT,
            env={**os.environ, "DATABASE_URL": database_url, "PYTHONWARNINGS": "default"},
            capture_output=True,
            text=True,
            timeout=120,
        )

    return _run
