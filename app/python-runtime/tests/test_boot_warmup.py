#!/usr/bin/env python3
"""The boot-time import warm-up — ONE quiet full catalog build at boot.

Local, stdlib-only, self-contained, no network, no device: run with

    python3 app/python-runtime/tests/test_boot_warmup.py

and expect exit 0. ``moch.gateway_server`` is stdlib-only at import time;
``model_tools`` is faked via ``sys.modules`` so nothing hermes-side is
imported (and the fake is removed again afterwards, so these tests can share
a process with the ones that import the real thing).

What this pins:

- ``_warm_imports_and_catalog`` builds the full catalog exactly once, quietly
  (memoized), so the first session's first catalog build hits a warm memo.
- A missing hermes side is swallowed: boot must never die on warm-up.
- The browser warm-up loop that used to live next to it is gone: the browser
  is the host's ``moch-browser`` MCP server, configured before the first
  session is built, so there is no "registry matures late" window to poll for.
"""

from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path

_TEST_TESTS_DIR = Path(__file__).resolve().parent
_PY_RUNTIME = _TEST_TESTS_DIR.parent
for _p in (str(_PY_RUNTIME),):
    if _p not in sys.path:
        sys.path.insert(0, _p)

# moch.gateway_server is stdlib-only at import time — safe on bare python3.
from moch import gateway_server  # noqa: E402


class _FakeHermesTools:
    """A stand-in for hermes' ``model_tools`` that counts catalog builds."""

    def __init__(self):
        self.calls = {"get_tool_definitions": 0, "get_tool_definitions_args": None}
        self._saved: dict[str, object] = {}
        mod = types.ModuleType("model_tools")

        def get_tool_definitions(enabled=None, disabled=None, quiet_mode=False):
            self.calls["get_tool_definitions"] += 1
            self.calls["get_tool_definitions_args"] = (enabled, disabled, quiet_mode)
            return []

        mod.get_tool_definitions = get_tool_definitions  # type: ignore[attr-defined]
        self._saved["model_tools"] = sys.modules.get("model_tools")
        sys.modules["model_tools"] = mod

    def restore(self) -> None:
        previous = self._saved["model_tools"]
        if previous is None:
            sys.modules.pop("model_tools", None)
        else:
            sys.modules["model_tools"] = previous  # type: ignore[assignment]


class WarmKitTests(unittest.TestCase):
    """_warm_imports_and_catalog — one quiet full build at boot."""

    def setUp(self):
        self._fake = None

    def tearDown(self):
        if self._fake is not None:
            self._fake.restore()

    def test_builds_full_catalog_exactly_once_quietly(self):
        self._fake = _FakeHermesTools()
        gateway_server._warm_imports_and_catalog()
        calls = self._fake.calls
        self.assertEqual(calls["get_tool_definitions"], 1)
        self.assertEqual(calls["get_tool_definitions_args"], (None, None, True), "full catalog, quiet (memoized)")

    def test_missing_hermes_side_is_swallowed(self):
        # No fake: model_tools is not importable on bare python3 — the warm
        # kit must stay best-effort, exactly like the Tier A module imports.
        sys.modules.pop("model_tools", None)
        gateway_server._warm_imports_and_catalog()  # must not raise

    def test_no_browser_warm_up_machinery_remains(self):
        """The browser is configured before the first session (browser_gate),
        so the old polling loop and its model-only notes must not come back
        as dead code that looks load-bearing."""
        for name in (
            "_prewarm_browser_loop", "_prewarm_poll_delay", "_browser_prewarm_probe",
            "_browser_tools_registered", "_MOCH_WARMING_NOTE", "_MOCH_GATE_OFF_NOTE",
            "_moch_prompt_note", "_looks_like_browser_request", "_install_moch_model_note",
        ):
            self.assertFalse(hasattr(gateway_server, name), name)


if __name__ == "__main__":
    unittest.main(verbosity=2)
