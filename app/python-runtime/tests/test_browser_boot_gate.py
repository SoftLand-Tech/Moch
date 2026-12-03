#!/usr/bin/env python3
"""BUG-105 regression tests — the boot browser gate must not arm from a STALE relay.json.

Local, stdlib-only, self-contained, no network, no device: run with

    python3 app/python-runtime/tests/test_browser_boot_gate.py

and expect exit 0 with ``OK``. Mirrors test_browser_attach.py conventions.

The failure this pins: ``CdpRelay.stop()`` never deletes
``<hermesHome>/browser/relay.json`` (the token is deliberately stable per
install), so after ANY app restart the file describes a DEAD relay in a dead
process. ``moch.hermes_boot._prepare_home`` used to arm
``BROWSER_CDP_URL`` + ``MOCH_BROWSER_RELAY=1`` from it unconditionally, which
made ``check_browser_requirements()`` advertise every browser tool — and every
call then died as "No browser page…" (the "the browser is dead" report). The
relay is in-process, so the file's ``pid`` must equal THIS pid for the file to
be evidence of a live relay; anything else defers to the live
``moch.browser_gate.activate`` flip (Browser screen opened → tools appear
mid-session, no restart).
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest import mock

_TESTS_DIR = Path(__file__).resolve().parent
_PY_RUNTIME = _TESTS_DIR.parent
_HERMES_SRC = _PY_RUNTIME.parent / "hermes-src"  # app/hermes-src (sibling of python-runtime)
for _p in (str(_PY_RUNTIME), str(_HERMES_SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from moch.hermes_boot import _prepare_home  # noqa: E402

_RELAY_KEYS = ("BROWSER_CDP_URL", "MOCH_BROWSER_RELAY")
_TOKEN = "tok" + "a" * 28
# A loopback port with nothing listening; the probe must fail fast against it.
_DEAD_PORT = 9451

# The relay-down distinction lives in the vendored webview backend; same
# sys.path treatment as test_browser_attach.py (stdlib + stubbed requests).
try:
    import requests  # noqa: F401
except ImportError:
    sys.modules["requests"] = types.ModuleType("requests")


class BootGatePidTests(unittest.TestCase):
    """``_prepare_home`` arms the browser gate ONLY from a same-process relay.json."""

    def setUp(self) -> None:
        self._env_snapshot = dict(os.environ)
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name) / ".hermes"
        os.environ["HERMES_HOME"] = str(self.home)
        for key in _RELAY_KEYS:
            os.environ.pop(key, None)

    def tearDown(self) -> None:
        os.environ.clear()
        os.environ.update(self._env_snapshot)
        self._tmp.cleanup()

    # ── helpers ──────────────────────────────────────────────────────────────

    def _write_relay(self, payload: dict) -> None:
        browser_dir = self.home / "browser"
        browser_dir.mkdir(parents=True, exist_ok=True)
        (browser_dir / "relay.json").write_text(json.dumps(payload), encoding="utf-8")

    def _gate_url(self) -> str:
        return f"http://127.0.0.1:9334/{_TOKEN}"

    # ── the regression ───────────────────────────────────────────────────────

    def test_stale_pid_does_not_arm(self):
        """The bug: a file from the previous process advertised tools against a dead relay."""
        self._write_relay({"token": _TOKEN, "port": 9334, "pid": os.getpid() + 4242})
        _prepare_home(self.home)
        for key in _RELAY_KEYS:
            self.assertNotIn(key, os.environ,
                             f"stale relay.json armed {key} — tools would be advertised with the relay down")

    def test_current_pid_arms(self):
        """Same-process file (Browser screen opened before gateway boot): arm as before."""
        self._write_relay({"token": _TOKEN, "port": 9334, "pid": os.getpid()})
        _prepare_home(self.home)
        self.assertEqual(os.environ.get("BROWSER_CDP_URL"), self._gate_url())
        self.assertEqual(os.environ.get("MOCH_BROWSER_RELAY"), "1")

    # ── edges that must stay inert ───────────────────────────────────────────

    def test_missing_pid_field_does_not_arm(self):
        """Pre-BUG-105 files carry no pid — treat as stale, never arm."""
        self._write_relay({"token": _TOKEN, "port": 9334})
        _prepare_home(self.home)
        for key in _RELAY_KEYS:
            self.assertNotIn(key, os.environ)

    def test_malformed_file_does_not_crash_and_does_not_arm(self):
        browser_dir = self.home / "browser"
        browser_dir.mkdir(parents=True, exist_ok=True)
        (browser_dir / "relay.json").write_text("{not json", encoding="utf-8")
        _prepare_home(self.home)  # must not raise — boot never dies on this file
        for key in _RELAY_KEYS:
            self.assertNotIn(key, os.environ)

    def test_preset_env_survives_stale_file(self):
        """Manual PC workflow (BROWSER_CDP_URL set by hand): a stale file must
        not clobber it — this branch only ever arms FROM the file."""
        manual = "http://127.0.0.1:9222/json"
        os.environ["BROWSER_CDP_URL"] = manual
        self._write_relay({"token": _TOKEN, "port": 9334, "pid": os.getpid() + 1})
        _prepare_home(self.home)
        self.assertEqual(os.environ.get("BROWSER_CDP_URL"), manual)

    def test_absent_file_unchanged(self):
        """No file ⇒ no arm (the documented rollback state)."""
        _prepare_home(self.home)
        for key in _RELAY_KEYS:
            self.assertNotIn(key, os.environ)


class OptionalMcpsCatalogTests(unittest.TestCase):
    """MCP catalog seeding (BUG-118 follow-up): mcp_catalog._catalog_root reads
    exactly ONE root, so ``_prepare_home`` keeps ``HERMES_OPTIONAL_MCPS`` at
    ``<HERMES_HOME>/optional-mcps`` and SEEDS the catalog shipped in the
    vendored tree (app/hermes-src/optional-mcps) into it — bundled entries and
    hand-dropped ones then coexist in the single root instead of one hiding the
    other. Seeding never overwrites: an existing entry of the same name is
    hand-dropped or already seeded, so steady-state boots copy nothing."""

    def setUp(self) -> None:
        self._env_snapshot = dict(os.environ)
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name) / ".hermes"
        os.environ["HERMES_HOME"] = str(self.home)
        os.environ.pop("HERMES_OPTIONAL_MCPS", None)
        # A stand-in vendored tree: _vendored_root is mocked at it so these
        # tests stay self-contained (the real root holds all 65 bundled entries).
        self.vendored = Path(self._tmp.name) / "vendor-root"
        self.bundled = self.vendored / "optional-mcps"

    def tearDown(self) -> None:
        os.environ.clear()
        os.environ.update(self._env_snapshot)
        self._tmp.cleanup()

    # ── helpers ──────────────────────────────────────────────────────────────

    def _bundle(self, name: str, manifest: str = "manifest_version: 1\n") -> None:
        entry = self.bundled / name
        entry.mkdir(parents=True, exist_ok=True)
        (entry / "manifest.yaml").write_text(manifest, encoding="utf-8")

    def _prepare_with_vendored(self) -> None:
        with mock.patch("moch.hermes_boot._vendored_root", return_value=self.vendored):
            _prepare_home(self.home)

    # ── the seeding ──────────────────────────────────────────────────────────

    def test_bundled_entries_are_seeded_into_home(self):
        """Every vendored <name>/ holding a manifest lands in the home
        optional-mcps dir, and the override stays pointed there."""
        self._bundle("airtable")
        (self.bundled / "not-an-entry").mkdir(parents=True)  # no manifest.yaml ⇒ skipped
        self._prepare_with_vendored()
        seeded = self.home / "optional-mcps" / "airtable" / "manifest.yaml"
        self.assertTrue(seeded.is_file(), "bundled catalog entries must be seeded into the home dir")
        self.assertEqual(seeded.read_text(encoding="utf-8"), "manifest_version: 1\n",
                         "the seeded manifest must be a copy of the vendored one")
        self.assertFalse((self.home / "optional-mcps" / "not-an-entry").exists(),
                         "a vendored dir without manifest.yaml is not a catalog entry")
        self.assertEqual(os.environ["HERMES_OPTIONAL_MCPS"], str(self.home / "optional-mcps"),
                         "the single catalog root must stay the home dir")

    def test_hand_dropped_entry_is_not_overwritten(self):
        """A home entry of the same name wins: the seed must not clobber it."""
        hand = self.home / "optional-mcps" / "airtable"
        hand.mkdir(parents=True)
        (hand / "manifest.yaml").write_text("name: hand-dropped\n", encoding="utf-8")
        self._bundle("airtable")
        self._prepare_with_vendored()
        self.assertEqual((hand / "manifest.yaml").read_text(encoding="utf-8"), "name: hand-dropped\n",
                         "the seed must never overwrite a hand-dropped catalog entry")

    def test_already_seeded_entry_is_not_copied_again(self):
        """Steady-state boot does no copying: a seeded entry is left untouched
        on the next run."""
        self._bundle("airtable")
        self._prepare_with_vendored()
        seeded = self.home / "optional-mcps" / "airtable" / "manifest.yaml"
        seeded.write_text("locally edited\n", encoding="utf-8")
        self._prepare_with_vendored()
        self.assertEqual(seeded.read_text(encoding="utf-8"), "locally edited\n",
                         "the second boot must not re-copy an already-seeded entry")

    def test_incomplete_seed_is_retried(self):
        """An interrupted copy leaves a target dir with no manifest. That is
        not a catalog entry (list_catalog skips it), so the next boot must
        re-seed it instead of treating it as an existing entry forever."""
        self._bundle("airtable")
        partial = self.home / "optional-mcps" / "airtable"
        partial.mkdir(parents=True)
        (partial / "partial.txt").write_text("interrupted", encoding="utf-8")
        self._prepare_with_vendored()
        self.assertTrue((partial / "manifest.yaml").is_file(),
                        "a manifest-less partial seed must be re-seeded on the next boot")


class RelayDownErrorTests(unittest.TestCase):
    """``webview_navigate`` must tell a dead relay from a live one with no page."""

    def setUp(self) -> None:
        self._saved = os.environ.get("BROWSER_CDP_URL")
        os.environ["BROWSER_CDP_URL"] = f"http://127.0.0.1:{_DEAD_PORT}/{_TOKEN}"

    def tearDown(self) -> None:
        if self._saved is None:
            os.environ.pop("BROWSER_CDP_URL", None)
        else:
            os.environ["BROWSER_CDP_URL"] = self._saved

    def test_unreachable_relay_reports_down(self):
        from tools.browser_webview import _RELAY_DOWN_ERROR, _relay_down_error

        self.assertEqual(_relay_down_error(), _RELAY_DOWN_ERROR,
                         "a dead relay must yield the open-the-Browser-screen instruction")

    def test_reachable_relay_reports_none(self):
        from tools import browser_webview

        def fake_get(url, **kwargs):
            class _Resp:
                ok = True

            return _Resp()

        with mock.patch("requests.get", new=fake_get):
            self.assertIsNone(browser_webview._relay_down_error(),
                              "relay up + probe ok ⇒ generic no-live-page message is the truth")

    def test_no_url_configured_reports_none(self):
        from tools import browser_webview

        os.environ.pop("BROWSER_CDP_URL")
        self.assertIsNone(browser_webview._relay_down_error())


class GateDeactivateTests(unittest.TestCase):
    """BUG-99 / BH-000045: ``moch.browser_gate.deactivate`` — the exact mirror
    of ``activate`` an in-process relay stop needs (``BrowserRelayModule.stop``
    calls it after ``CdpRelay.stop()``): env gates cleared, BOTH tool caches
    cleared, idempotent. Without it a stopped relay left tools advertised
    against an endpoint that never answers — every call dying as
    "No browser page…"."""

    _ENV_KEYS = ("BROWSER_CDP_URL", "MOCH_BROWSER_RELAY")

    def setUp(self) -> None:
        from moch import browser_gate

        self.gate = browser_gate
        self._env_snapshot = dict(os.environ)
        for key in self._ENV_KEYS:
            os.environ.pop(key, None)
        # Deterministic cache-clear witnesses: the heavy imports inside
        # _broadcast_catalog_change are faked (model_tools pulls httpx; the
        # live-session refresh pulls the whole gateway).
        calls = {"check_fn": 0, "tool_defs": 0}
        fake_model_tools = types.ModuleType("model_tools")
        fake_model_tools._clear_tool_defs_cache = lambda: calls.__setitem__("tool_defs", calls["tool_defs"] + 1)
        fake_tg_server = types.ModuleType("tui_gateway.server")
        fake_tg_server._sessions, fake_tg_server._sessions_lock = {}, threading.Lock()
        fake_tg_server._emit = lambda *a, **k: None
        fake_tg_server._session_info = lambda *a, **k: {}
        fake_mcp = types.ModuleType("tools.mcp_tool_agent")
        fake_mcp.refresh_agent_mcp_tools = lambda *a, **k: None
        modules = {
            "model_tools": fake_model_tools,
            "tui_gateway": types.ModuleType("tui_gateway"),
            "tui_gateway.server": fake_tg_server,
            "tools.mcp_tool_agent": fake_mcp,
        }
        patcher = mock.patch.dict(sys.modules, modules)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.calls = calls
        import tools.registry as registry_mod

        def _count_check_fn() -> None:
            calls["check_fn"] += 1

        reg_patcher = mock.patch.object(registry_mod, "invalidate_check_fn_cache", _count_check_fn)
        reg_patcher.start()
        self.addCleanup(reg_patcher.stop)
        # Reset the module state so tests are order-independent.
        self.gate._STATE.update(active=False, url=None, port=0, activated_at=None)
        self.addCleanup(self.gate.deactivate)

    def tearDown(self) -> None:
        os.environ.clear()
        os.environ.update(self._env_snapshot)

    # ── the regression ───────────────────────────────────────────────────────

    def test_deactivate_clears_env_and_state(self):
        self.gate.activate(9334, _TOKEN)
        self.assertEqual(os.environ.get("MOCH_BROWSER_RELAY"), "1")
        status = self.gate.deactivate(9334, _TOKEN)
        for key in self._ENV_KEYS:
            self.assertNotIn(key, os.environ,
                             f"a stopped relay must not leave {key} armed behind it")
        self.assertFalse(status["active"])
        self.assertIsNone(status["url"])
        self.assertFalse(self.gate.is_active())

    def test_deactivate_clears_both_caches(self):
        """The BUG-107/BUG-132 pair: check_fn verdicts AND the assembled
        tool-defs memo — a one-sided clear keeps replaying the stale catalog."""
        self.gate.activate(9334, _TOKEN)
        self.calls["check_fn"] = 0
        self.calls["tool_defs"] = 0
        self.gate.deactivate(9334, _TOKEN)
        self.assertGreaterEqual(self.calls["check_fn"], 1, "check_fn cache must be invalidated")
        self.assertGreaterEqual(self.calls["tool_defs"], 1, "tool-defs cache must be invalidated")

    def test_deactivate_is_idempotent(self):
        self.gate.activate(9334, _TOKEN)
        first = self.gate.deactivate(9334, _TOKEN)
        second = self.gate.deactivate(9334, _TOKEN)  # must not raise
        for key in self._ENV_KEYS:
            self.assertNotIn(key, os.environ)
        self.assertEqual(first, second)
        self.assertFalse(second["active"])

    def test_deactivate_preserves_manual_env_override(self):
        """A hand-set PC ``BROWSER_CDP_URL`` that does not point at the
        activated relay survives the relay's stop (only what the relay armed
        is cleared); ``MOCH_BROWSER_RELAY`` never survives."""
        manual = "http://127.0.0.1:9222/json"
        self.gate.activate(9334, _TOKEN)
        os.environ["BROWSER_CDP_URL"] = manual  # re-pointed by hand after arming
        self.gate.deactivate(9334, _TOKEN)
        self.assertEqual(os.environ.get("BROWSER_CDP_URL"), manual)
        self.assertNotIn("MOCH_BROWSER_RELAY", os.environ)

    def test_deactivate_without_activate_still_disarms_boot_armed_env(self):
        """Boot armed the env from relay.json (no in-process activate yet) —
        the stop's deactivate still clears it (url is unknown, not mismatched)."""
        os.environ["BROWSER_CDP_URL"] = f"http://127.0.0.1:9334/{_TOKEN}"
        os.environ["MOCH_BROWSER_RELAY"] = "1"
        self.gate.deactivate(9334, _TOKEN)
        for key in self._ENV_KEYS:
            self.assertNotIn(key, os.environ)


if __name__ == "__main__":
    unittest.main(verbosity=2)
