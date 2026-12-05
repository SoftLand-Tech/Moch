#!/usr/bin/env python3
"""Hermes gets the browser from Moch's ``moch-browser`` MCP server.

Local, stdlib-only, self-contained, no network, no device: run with

    python3 app/python-runtime/tests/test_browser_mcp_gate.py

and expect exit 0. ``moch.browser_gate`` only touches hermes inside its
functions, so the hermes side (the gateway server, the tool registry, the MCP
discovery) is faked through ``sys.modules`` — and put back exactly as it was
in ``tearDown``, because the whole suite runs in one process with tests that
import the real modules.

What this pins:

- Only the host's own server URL is accepted: loopback, http, token present.
- ``apply`` writes the server into config.yaml, disables Hermes' built-in
  ``browser`` toolset (keeping whatever else was disabled), and DEREGISTERS
  Hermes' own ``browser_*`` tools while leaving MCP tools alone.
- ``apply`` is idempotent — the Kotlin relay arm loop re-notifies every
  second until the gateway is up.
- ``apply`` connects the server and rebuilds live sessions' tool lists; a
  missing gateway (boot order) is not an error.
- ``remove`` disables the server entry and is idempotent.
- ``arm_from_env`` applies exactly the URL the host passed at spawn.
"""

from __future__ import annotations

import copy
import os
import sys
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

from moch import browser_gate  # noqa: E402

_TOKEN = "0123456789abcdef" * 2
_URL = f"http://127.0.0.1:9336/{_TOKEN}"
_MCP_TOOL = "mcp__moch_browser__browser_navigate"
_HERMES_BROWSER_TOOLS = ("browser_navigate", "browser_snapshot", "browser_click", "browser_tab_switch", "browser_vault_unlock")
_OTHER_TOOLS = ("web_search", "terminal", _MCP_TOOL)


class _SwappedModules:
    """Temporarily replaces modules in ``sys.modules`` and on their parent
    package; ``restore`` puts every binding back exactly as it was."""

    def __init__(self) -> None:
        self._sys: dict[str, object] = {}
        self._attrs: list[tuple[object, str, bool, object]] = []

    def install(self, dotted: str, module: types.ModuleType) -> None:
        parent_name, _, leaf = dotted.rpartition(".")
        if dotted not in self._sys:
            self._sys[dotted] = sys.modules.get(dotted)
        if parent_name:
            parent = sys.modules.get(parent_name)
            if parent is None:
                parent = types.ModuleType(parent_name)
                self.install(parent_name, parent)
            self._attrs.append((parent, leaf, hasattr(parent, leaf), getattr(parent, leaf, None)))
            setattr(parent, leaf, module)
        sys.modules[dotted] = module

    def restore(self) -> None:
        for parent, leaf, had, old in reversed(self._attrs):
            if had:
                setattr(parent, leaf, old)
            else:
                delattr(parent, leaf)
        self._attrs.clear()
        for dotted, old in self._sys.items():
            if old is None:
                sys.modules.pop(dotted, None)
            else:
                sys.modules[dotted] = old
        self._sys.clear()


class _FakeRegistry:
    def __init__(self, names) -> None:
        self.entries = {
            name: types.SimpleNamespace(
                name=name,
                toolset="mcp-moch-browser" if name.startswith("mcp__") else "browser",
                handler=lambda args, **kw: "{}",
            )
            for name in names
        }
        self.deregistered: list[str] = []

    def get_all_entries(self):
        return list(self.entries.values())

    def deregister(self, name: str) -> None:
        self.deregistered.append(name)
        self.entries.pop(name, None)


class _Harness:
    """The hermes side ``browser_gate`` talks to, as plain in-memory objects."""

    def __init__(self, *, with_gateway: bool = True) -> None:
        self.config: dict = {}
        self.sessions: dict = {}
        self.emitted: list = []
        self.registry = _FakeRegistry((*_HERMES_BROWSER_TOOLS, *_OTHER_TOOLS))
        self.discover_calls = 0
        self.reconcile_calls = 0
        self.reprobed = 0
        self.refreshed: list = []
        self.swap = _SwappedModules()

        registry_mod = types.ModuleType("tools.registry")
        registry_mod.registry = self.registry  # type: ignore[attr-defined]
        agent_mod = types.ModuleType("tools.mcp_tool_agent")
        agent_mod.reprobe_tool_availability = lambda: setattr(self, "reprobed", self.reprobed + 1)  # type: ignore[attr-defined]

        def refresh_agent_mcp_tools(agent, **kwargs):
            self.refreshed.append((agent, kwargs))
            agent.tools = [t for t in agent.tools if not t.startswith("browser_")]
            return {_MCP_TOOL}

        agent_mod.refresh_agent_mcp_tools = refresh_agent_mcp_tools  # type: ignore[attr-defined]
        discovery_mod = types.ModuleType("tools.mcp_tool_discovery")

        def discover_mcp_tools(allowed_mcp_names=None):
            self.discover_calls += 1
            return [_MCP_TOOL]

        def reconcile_mcp_servers_with_config():
            self.reconcile_calls += 1
            return {"removed": ["moch-browser"], "added": [], "pending": []}

        discovery_mod.discover_mcp_tools = discover_mcp_tools  # type: ignore[attr-defined]
        discovery_mod.reconcile_mcp_servers_with_config = reconcile_mcp_servers_with_config  # type: ignore[attr-defined]
        for name, module in (("tools.registry", registry_mod), ("tools.mcp_tool_agent", agent_mod), ("tools.mcp_tool_discovery", discovery_mod)):
            self.swap.install(name, module)

        hermes_cli = types.ModuleType("hermes_cli")
        config_mod = types.ModuleType("hermes_cli.config")
        config_mod.load_config = lambda: self.config  # type: ignore[attr-defined]
        self.swap.install("hermes_cli", hermes_cli)
        self.swap.install("hermes_cli.config", config_mod)

        if with_gateway:
            self.install_gateway()

    def install_gateway(self) -> None:
        server = types.ModuleType("tui_gateway.server")
        harness = self

        def _write_config_key(key_path: str, value) -> None:
            cfg = harness.config
            *parents, leaf = key_path.split(".")
            for key in parents:
                if not isinstance(cfg.get(key), dict):
                    cfg[key] = {}
                cfg = cfg[key]
            cfg[leaf] = copy.deepcopy(value)

        server._write_config_key = _write_config_key  # type: ignore[attr-defined]
        server._load_cfg_raw = lambda: copy.deepcopy(harness.config)  # type: ignore[attr-defined]
        server._sessions = self.sessions  # type: ignore[attr-defined]
        server._sessions_lock = threading.Lock()  # type: ignore[attr-defined]
        server._load_enabled_toolsets = lambda platform=None: ["hermes-cli"]  # type: ignore[attr-defined]
        server._emit = lambda *args, **kwargs: harness.emitted.append(args)  # type: ignore[attr-defined]
        server._session_info = lambda agent, sess: {"ok": True}  # type: ignore[attr-defined]
        self.swap.install("tui_gateway", types.ModuleType("tui_gateway"))
        self.swap.install("tui_gateway.server", server)

    def restore(self) -> None:
        self.swap.restore()

    def add_live_session(self, sid: str):
        agent = types.SimpleNamespace(tools=["web_search", "browser_navigate", "browser_snapshot"])
        self.sessions[sid] = {"agent": agent, "profile_home": None}
        return agent


class _GateTestCase(unittest.TestCase):
    def setUp(self) -> None:
        browser_gate._STATE.update(url=None, applied_at=None, native_tools_removed=0)
        self._env = os.environ.get(browser_gate.ENV_URL)
        os.environ.pop(browser_gate.ENV_URL, None)
        self.harness = _Harness()

    def tearDown(self) -> None:
        self.harness.restore()
        browser_gate._STATE.update(url=None, applied_at=None, native_tools_removed=0)
        if self._env is None:
            os.environ.pop(browser_gate.ENV_URL, None)
        else:
            os.environ[browser_gate.ENV_URL] = self._env


class NormalizeUrlTests(unittest.TestCase):
    def test_accepts_the_host_server_url(self):
        self.assertEqual(browser_gate.normalize_url(_URL), _URL)
        self.assertEqual(browser_gate.normalize_url(f"  {_URL}\n"), _URL, "surrounding whitespace is tolerated")
        self.assertEqual(browser_gate.normalize_url("http://127.0.0.1:1/" + "a-b_C" * 6), "http://127.0.0.1:1/" + "a-b_C" * 6)

    def test_rejects_everything_else(self):
        bad = [
            "", None, 42,
            f"https://127.0.0.1:9336/{_TOKEN}",          # not the scheme the host uses
            f"http://localhost:9336/{_TOKEN}",           # name, not the literal loopback address
            f"http://127.0.0.1:9336",                    # no token: an open door
            f"http://127.0.0.1:9336/",                   # no token
            "http://127.0.0.1:9336/short",               # too short to be a token
            f"http://10.0.0.2:9336/{_TOKEN}",            # not loopback
            f"http://127.0.0.1:99999/{_TOKEN}",          # no such port
            f"http://127.0.0.1:9336/{_TOKEN}/mcp",       # a path under the token, not the server root
            f"ws://127.0.0.1:9336/{_TOKEN}",
        ]
        for candidate in bad:
            with self.subTest(candidate=candidate):
                self.assertIsNone(browser_gate.normalize_url(candidate))


class ApplyTests(_GateTestCase):
    def test_writes_the_server_and_disables_the_builtin_browser_toolset(self):
        out = browser_gate.apply(_URL)
        self.assertTrue(out["ok"] and out["changed"], out)
        self.assertEqual(self.harness.config["mcp_servers"]["moch-browser"], {"url": _URL, "enabled": True})
        self.assertEqual(self.harness.config["agent"]["disabled_toolsets"], ["browser"])
        self.assertEqual(self.harness.config["tools"]["tool_search"]["enabled"], "off")
        self.assertTrue(out["persisted"])
        self.assertEqual(browser_gate.status()["url"], _URL)
        self.assertTrue(browser_gate.is_active())

    def test_keeps_whatever_else_was_disabled(self):
        self.harness.config["agent"] = {"disabled_toolsets": ["web", "cronjob"]}
        browser_gate.apply(_URL)
        self.assertEqual(self.harness.config["agent"]["disabled_toolsets"], ["web", "cronjob", "browser"])
        # The comma-separated string form hermes also reads is understood.
        self.harness.config["agent"] = {"disabled_toolsets": "web, cronjob"}
        browser_gate._STATE["url"] = None
        browser_gate.apply(_URL.replace("9336", "9337"))
        self.assertEqual(self.harness.config["agent"]["disabled_toolsets"], ["web", "cronjob", "browser"])

    def test_tool_search_goes_off_so_the_browser_is_not_hidden_behind_the_bridge(self):
        """Hermes defers EVERY MCP tool behind tool_search/tool_describe/tool_call
        whenever Tool Search is on, and it is on by default. Its own browser_*
        tools were core and always visible; the MCP browser must be too."""
        browser_gate.apply(_URL)
        self.assertEqual(self.harness.config["tools"]["tool_search"]["enabled"], "off")
        # An explicit user choice is respected, whichever way it goes.
        self.harness.config = {}
        browser_gate._STATE["url"] = None
        self.harness.config["tools"] = {"tool_search": {"enabled": "on"}}
        browser_gate.apply(_URL)
        self.assertEqual(self.harness.config["tools"]["tool_search"]["enabled"], "on", "the user's pin is not overwritten")
        # The raw view is what decides this: hermes' merged view always carries
        # the default "auto", which must not read as a user choice.
        self.assertIs(browser_gate.tool_search_is_explicit({"tools": {"tool_search": {"threshold_pct": 5}}}), False)
        self.assertIs(browser_gate.tool_search_is_explicit({"tools": {}}), None)
        # A `tools:` list (platform toolsets) is never clobbered to reach the setting.
        self.harness.config = {"tools": ["hermes-cli"]}
        browser_gate._STATE["url"] = None
        out = browser_gate.apply(_URL)
        self.assertTrue(out["ok"], out)
        self.assertEqual(self.harness.config["tools"], ["hermes-cli"])
        self.assertEqual(self.harness.config["mcp_servers"]["moch-browser"]["url"], _URL)

    def test_only_writes_what_changed(self):
        browser_gate.apply(_URL)
        written = []
        server = sys.modules["tui_gateway.server"]
        original = server._write_config_key

        def counting(key_path, value):
            written.append(key_path)
            original(key_path, value)

        server._write_config_key = counting
        browser_gate._STATE["url"] = None
        out = browser_gate.apply(_URL)
        self.assertTrue(out["ok"] and out["changed"], out)
        self.assertEqual(written, [], "everything already has its wanted value; config.yaml is not rewritten")

    def test_removes_hermes_own_browser_tools_but_never_mcp_tools(self):
        browser_gate.apply(_URL)
        self.assertEqual(self.harness.registry.deregistered, sorted(_HERMES_BROWSER_TOOLS))
        self.assertEqual(sorted(self.harness.registry.entries), sorted(_OTHER_TOOLS))
        self.assertIn(_MCP_TOOL, self.harness.registry.entries, "MCP tools are named mcp__… and must survive")
        self.assertEqual(browser_gate.status()["native_tools_removed"], len(_HERMES_BROWSER_TOOLS))

    def test_is_idempotent_for_the_same_url(self):
        first = browser_gate.apply(_URL)
        second = browser_gate.apply(_URL)
        self.assertEqual((first["changed"], second["changed"]), (True, False))
        self.assertTrue(second["ok"])
        # Nothing is written, connected or refreshed a second time.
        self.assertEqual(self.harness.discover_calls, 1)
        self.assertEqual(self.harness.reprobed, 1)
        self.assertEqual(self.harness.registry.deregistered, sorted(_HERMES_BROWSER_TOOLS))

    def test_a_new_url_is_applied_over_the_old_one(self):
        other = _URL.replace("9336", "9337")
        browser_gate.apply(_URL)
        out = browser_gate.apply(other)
        self.assertTrue(out["changed"])
        self.assertEqual(self.harness.config["mcp_servers"]["moch-browser"]["url"], other)
        self.assertEqual(self.harness.discover_calls, 2, "the server at the new address is connected too")

    def test_rejects_anything_that_is_not_the_moch_server_url(self):
        for bad in (None, "", "https://evil.example/" + _TOKEN, "http://127.0.0.1:9336/no-token"):
            with self.subTest(bad=bad):
                out = browser_gate.apply(bad)
                self.assertFalse(out["ok"], out)
                self.assertFalse(out.get("changed"))
        self.assertEqual(self.harness.config, {}, "nothing is persisted for a rejected URL")
        self.assertEqual(self.harness.registry.deregistered, [])
        self.assertFalse(browser_gate.is_active())

    def test_connects_the_server_and_rebuilds_live_sessions(self):
        agent = self.harness.add_live_session("s1")
        out = browser_gate.apply(_URL)
        self.assertEqual(out["mcp_tools"], [_MCP_TOOL])
        self.assertEqual(out["sessions_refreshed"], 1)
        self.assertEqual([a for a, _kw in self.harness.refreshed], [agent])
        # enabled_override re-resolves toolsets so the disabled browser toolset applies.
        self.assertEqual(self.harness.refreshed[0][1]["enabled_override"], ["hermes-cli"])
        self.assertNotIn("browser_navigate", agent.tools, "the Python browser tools leave the live session")
        self.assertTrue(any(args[:2] == ("session.info", "s1") for args in self.harness.emitted))

    def test_survives_a_missing_gateway(self):
        self.harness.restore()
        self.harness = _Harness(with_gateway=False)
        out = browser_gate.apply(_URL)
        self.assertTrue(out["ok"] and out["changed"], out)
        self.assertFalse(out["persisted"], "nothing to persist through yet")
        self.assertEqual(out["sessions_refreshed"], 0)
        self.assertEqual(browser_gate.status()["url"], _URL, "the gate is still armed for the live notification")
        self.assertEqual(self.harness.registry.deregistered, sorted(_HERMES_BROWSER_TOOLS))

    def test_a_deregistration_that_fails_does_not_stop_the_others(self):
        original = self.harness.registry.deregister

        def flaky(name):
            if name == "browser_click":
                raise PermissionError("nope")
            original(name)

        self.harness.registry.deregister = flaky
        out = browser_gate.apply(_URL)
        self.assertTrue(out["ok"], out)
        self.assertNotIn("browser_click", self.harness.registry.deregistered)
        self.assertIn("browser_navigate", self.harness.registry.deregistered)
        self.assertEqual(browser_gate.status()["native_tools_removed"], len(_HERMES_BROWSER_TOOLS) - 1)


class CatalogBroadcastTests(_GateTestCase):
    """The rebroadcast the desktop workspace calls after pointing Hermes' own
    browser tools at its own Chromium."""

    def test_reprobes_and_refreshes_live_sessions(self):
        self.harness.add_live_session("s1")
        self.harness.add_live_session("s2")
        self.assertEqual(browser_gate.broadcast_catalog_change(), 2)
        self.assertEqual(self.harness.reprobed, 1)
        self.assertEqual(len(self.harness.refreshed), 2)
        self.assertTrue(any(args[:2] == ("session.info", "s1") for args in self.harness.emitted))

    def test_is_a_no_op_without_a_gateway(self):
        self.harness.restore()
        self.harness = _Harness(with_gateway=False)
        self.assertEqual(browser_gate.broadcast_catalog_change(), 0)


class RemoveTests(_GateTestCase):
    def test_disables_the_server_and_is_idempotent(self):
        browser_gate.apply(_URL)
        out = browser_gate.remove()
        self.assertTrue(out["ok"] and out["changed"], out)
        self.assertEqual(self.harness.config["mcp_servers"]["moch-browser"], {"enabled": False})
        self.assertEqual(self.harness.reconcile_calls, 1, "the disabled server is disconnected")
        self.assertFalse(browser_gate.is_active())
        again = browser_gate.remove()
        self.assertEqual((again["ok"], again["changed"]), (True, False))
        self.assertEqual(self.harness.reconcile_calls, 1)

    def test_without_apply_is_a_no_op(self):
        out = browser_gate.remove()
        self.assertEqual((out["ok"], out["changed"]), (True, False))
        self.assertEqual(self.harness.config, {})

    def test_does_not_bring_hermes_own_browser_tools_back(self):
        """On this phone the MCP server IS the browser; with the relay down
        the Python tools could not work either."""
        browser_gate.apply(_URL)
        browser_gate.remove()
        self.assertEqual(self.harness.registry.deregistered, sorted(_HERMES_BROWSER_TOOLS))
        self.assertEqual(self.harness.config["agent"]["disabled_toolsets"], ["browser"])


class ArmFromEnvTests(_GateTestCase):
    def test_applies_the_url_the_host_passed_at_spawn(self):
        os.environ[browser_gate.ENV_URL] = f" {_URL} "
        out = browser_gate.arm_from_env()
        self.assertTrue(out["ok"] and out["changed"], out)
        self.assertEqual(browser_gate.status()["url"], _URL)
        self.assertEqual(self.harness.config["mcp_servers"]["moch-browser"]["url"], _URL)

    def test_no_url_means_no_browser(self):
        self.assertIsNone(browser_gate.arm_from_env())
        self.assertEqual(self.harness.config, {})
        self.assertEqual(self.harness.registry.deregistered, [])
        os.environ[browser_gate.ENV_URL] = "http://127.0.0.1:9336/not-a-token"
        self.assertIsNone(browser_gate.arm_from_env(), "a malformed URL is ignored, not applied")
        self.assertEqual(self.harness.config, {})

    def test_boot_no_longer_arms_a_relay_file(self):
        """The old gate read <home>/browser/relay.json and flipped env vars;
        the relay file is the Rust server's business now, never Hermes'."""
        import tempfile

        from moch import hermes_boot

        self.assertFalse(hasattr(hermes_boot, "_arm_browser_gate_from_relay_file"))
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {"HERMES_HOME": tmp}, clear=False):
            home = Path(tmp)
            (home / "browser").mkdir()
            (home / "browser" / "relay.json").write_text(
                '{"token": "%s", "port": 9334, "pid": %d}' % (_TOKEN, os.getpid()), encoding="utf-8"
            )
            for key in ("BROWSER_CDP_URL", "MOCH_BROWSER_RELAY"):
                os.environ.pop(key, None)
            hermes_boot._prepare_home(home)
            self.assertNotIn("BROWSER_CDP_URL", os.environ)
            self.assertNotIn("MOCH_BROWSER_RELAY", os.environ)


# The relay-down distinction lives in the vendored webview backend, which
# stays in the tree; same sys.path treatment as test_browser_attach.py.
try:
    import requests  # noqa: F401
except ImportError:
    sys.modules["requests"] = types.ModuleType("requests")

_DEAD_PORT = 9451


class VendoredWebviewRelayDownTests(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
