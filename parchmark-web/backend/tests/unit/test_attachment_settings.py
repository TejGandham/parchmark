"""Unit tests for app.attachment_settings: the attachment limits are read and validated at import."""

import os
from collections.abc import Iterator
from importlib import reload
from types import ModuleType
from unittest.mock import patch

import pytest

import app.attachment_settings

_VARIABLES = ("ATTACHMENT_MAX_FILE_MB", "ATTACHMENT_MAX_FILES_PER_NOTE")


@pytest.fixture(autouse=True)
def _restore_module() -> Iterator[None]:
    """Reload the module with the session's environment afterwards, so other tests see the real values."""
    yield
    reload(app.attachment_settings)


def _load(**values: str) -> ModuleType:
    env = {k: v for k, v in os.environ.items() if k not in _VARIABLES}
    env.update(values)
    with patch.dict("os.environ", env, clear=True):
        return reload(app.attachment_settings)


def test_unset_variables_load_the_defaults():
    settings = _load()

    assert settings.MAX_FILE_MB == 50
    assert settings.MAX_FILES_PER_NOTE == 20


@pytest.mark.parametrize("value", ["", "   "], ids=["empty", "blank"])
def test_an_empty_value_counts_as_unset(value: str):
    settings = _load(ATTACHMENT_MAX_FILE_MB=value, ATTACHMENT_MAX_FILES_PER_NOTE=value)

    assert settings.MAX_FILE_MB == 50
    assert settings.MAX_FILES_PER_NOTE == 20


def test_values_come_from_the_environment():
    settings = _load(ATTACHMENT_MAX_FILE_MB="25", ATTACHMENT_MAX_FILES_PER_NOTE="5")

    assert settings.MAX_FILE_MB == 25
    assert settings.MAX_FILES_PER_NOTE == 5


def test_the_largest_allowed_file_size_loads():
    hard_max = app.attachment_settings.HARD_MAX_FILE_MB

    assert _load(ATTACHMENT_MAX_FILE_MB=str(hard_max)).MAX_FILE_MB == hard_max


@pytest.mark.parametrize(
    "value", ["abc", "1.5", "0", "-1", "10MB"], ids=["word", "decimal", "zero", "negative", "unit"]
)
@pytest.mark.parametrize("variable", _VARIABLES)
def test_a_value_that_is_not_a_positive_whole_number_refuses_to_load(variable: str, value: str):
    with pytest.raises(ValueError, match=variable):
        _load(**{variable: value})


def test_a_file_size_above_the_hard_maximum_refuses_to_load():
    too_large = str(app.attachment_settings.HARD_MAX_FILE_MB + 1)

    with pytest.raises(ValueError, match="ATTACHMENT_MAX_FILE_MB"):
        _load(ATTACHMENT_MAX_FILE_MB=too_large)
