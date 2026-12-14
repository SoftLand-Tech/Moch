#!/usr/bin/env python3
"""Hermes' REAL MCP client against a REAL ``moch-browser`` server.

Skipped unless a server is running. The Rust end-to-end test
(``rust-runtime/src/browser_mcp.rs``, ``e2e_browser_tools_drive_a_real_page``)
starts the server and a headless Chrome, then runs this file with Hermes'
dependencies available, so one command proves the whole chain:

    Rust server → MCP wire → Hermes client → registry → catalog → tool call → page

By hand:

    MOCH_BROWSER_MCP_URL=http://127.0.0.1:9336/<token> \
    MOCH_TEST_SITE_URL=http://127.0.0.1:8000 \
    <python with requirements-guest.txt installed> \
        -m unittest discover -s tests -p "test_hermes_mcp_integration.py" -v

Nothing here is faked: the real ``mcp`` SDK, the real discovery, the real
registry and the real catalog build.
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path

_URL = os.environ.get("MOCH_BROWSER_MCP_URL", "").strip()
_SITE = os.environ.get("MOCH_TEST_SITE_URL", "").strip().rstrip("/")
_SERVER = "moch-browser"
_PREFIX = "mcp__moch_browser__"

if _URL:
    # Hermes reads its home (and config.yaml) from HERMES_HOME at import, so a
    # throwaway home must exist BEFORE any hermes module is imported.
    _HOME = Path(tempfile.mkdtemp(prefix="moch-hermes-mcp-"))
    (_HOME / "config.yaml").write_text(
        # tool_search off: what moch.browser_gate writes for the embedded
        # install, without which Hermes hides every MCP tool behind its bridge.
        "mcp_servers:\n  %s:\n    url: %s\n    enabled: true\ntools:\n  tool_search:\n    enabled: \"off\"\n"
        % (_SERVER, _URL),
        encoding="utf-8",
    )
    os.environ["HERMES_HOME"] = str(_HOME)
    os.environ.pop("HERMES_SAFE_MODE", None)

_TESTS_DIR = Path(__file__).resolve().parent
_PY_RUNTIME = _TESTS_DIR.parent
_HERMES_SRC = _PY_RUNTIME.parent / "hermes-src"  # app/hermes-src (sibling of python-runtime)
for _p in (str(_PY_RUNTIME), str(_HERMES_SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)


def _text_of(result) -> str:
    """Hermes returns a tool result as a JSON string or dict; join whatever
    text content it carries, whatever the exact envelope."""
    if isinstance(result, str):
        try:
            result = json.loads(result)
        except ValueError:
            return result
    if isinstance(result, dict):
        if isinstance(result.get("result"), str):
            return result["result"]
        content = result.get("content")
        if isinstance(content, list):
            return "\n".join(
                block.get("text", "") for block in content if isinstance(block, dict) and block.get("type") == "text"
            )
        if "error" in result:
            return "ERROR: %s" % (result["error"],)
        return json.dumps(result)
    return str(result)


@unittest.skipUnless(_URL, "needs a running moch-browser MCP server (MOCH_BROWSER_MCP_URL)")
class HermesMcpClientToMochBrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import mcp  # noqa: F401
            import mcp.client.streamable_http  # noqa: F401
        except ImportError as exc:
            raise unittest.SkipTest("the mcp SDK is not installed (%s)" % exc)
        from tools.mcp_tool_discovery import discover_mcp_tools

        cls.tool_names = list(discover_mcp_tools() or [])
        cls.moch_tools = sorted(n for n in cls.tool_names if n.startswith(_PREFIX))

    # ── registration ────────────────────────────────────────────────────────

    def test_every_server_tool_lands_in_the_registry_under_the_mcp_prefix(self):
        from tools.registry import registry

        expected = sorted(
            "browser_" + name for name in (
                "navigate", "snapshot", "click", "type", "scroll", "back", "press", "get_images",
                "screenshot", "console", "eval", "tab_list", "tab_create", "tab_close", "tab_switch",
                "request_handoff",
            )
        )
        self.assertEqual(self.moch_tools, [_PREFIX + name for name in expected], "Hermes names MCP tools mcp__<server>__<tool>")
        for name in self.moch_tools:
            entry = registry.get_entry(name)
            self.assertIsNotNone(entry, name)
            schema = registry.get_schema(name)
            self.assertEqual(schema.get("name"), name)
            self.assertIn("parameters", schema, "%s carries its input schema" % name)
            self.assertEqual(schema["parameters"].get("type", "object"), "object", "%s inputSchema" % name)

    def test_tool_arguments_are_coerced_the_way_hermes_prepares_them(self):
        """`coerce_tool_args` is what every model call passes through first."""
        from model_tools import coerce_tool_args

        args = coerce_tool_args(_PREFIX + "browser_type", {"text": "hi", "submit": "true", "ref": 7})
        self.assertEqual(args, {"text": "hi", "submit": True, "ref": 7}, "a JSON number stays a number: the server must read it as text")

    # ── the catalog the model actually sees ─────────────────────────────────

    def test_the_catalog_offers_the_moch_browser_tools(self):
        import model_tools

        defs = model_tools.get_tool_definitions(None, None, quiet_mode=True) or []
        names = {d.get("function", {}).get("name") for d in defs}
        self.assertIn(_PREFIX + "browser_navigate", names, "the MCP browser must reach the model's tool list")
        self.assertIn(_PREFIX + "browser_request_handoff", names)

    def test_moch_gate_swaps_hermes_own_browser_tools_for_the_server(self):
        """The real ``moch.browser_gate`` against the real registry."""
        from moch import browser_gate

        browser_gate._STATE.update(url=None)
        out = browser_gate.apply(_URL)
        self.assertTrue(out["ok"], out)
        from tools.registry import registry

        self.assertEqual(browser_gate.native_browser_tool_names(), [], "Hermes' own browser_* tools are gone")
        self.assertIn(_PREFIX + "browser_navigate", [e.name for e in registry.get_all_entries()], "MCP tools stay")
        import yaml

        config = yaml.safe_load((_HOME / "config.yaml").read_text(encoding="utf-8"))
        self.assertEqual(config["mcp_servers"][_SERVER], {"url": _URL, "enabled": True})
        self.assertIn("browser", config["agent"]["disabled_toolsets"])

        import model_tools

        names = {d.get("function", {}).get("name") for d in model_tools.get_tool_definitions(None, None, quiet_mode=True) or []}
        self.assertNotIn("browser_navigate", names, "the Python browser tool must not be offered next to the MCP one")
        self.assertIn(_PREFIX + "browser_navigate", names)

    # ── driving the page through Hermes' dispatch ───────────────────────────

    def _call(self, tool: str, **arguments) -> str:
        from tools.registry import registry

        result = registry.dispatch(_PREFIX + tool, arguments)
        if isinstance(result, dict):
            self.assertNotIn("error", result, "%s failed: %r" % (tool, result))
        return _text_of(result)

    @unittest.skipUnless(_SITE, "needs the test site (MOCH_TEST_SITE_URL)")
    def test_navigate_click_and_read_back_through_hermes(self):
        shot = self._call("browser_navigate", url=_SITE + "/")
        self.assertTrue(shot.startswith("Navigated to " + _SITE + "/"), shot)
        self.assertIn("Title: Moch E2E Home", shot)
        self.assertIn("[e2] button \"Search\"", shot)
        self.assertNotIn("hunter2", shot, "a password field's value never reaches the model")
        counter = re.search(r"\[(e\d+)\] button \"Count\"", shot)
        self.assertIsNotNone(counter, shot)

        clicked = self._call("browser_click", ref="@" + counter.group(1))
        self.assertIn("Clicked element %s button \"Count\"" % counter.group(1), clicked)
        self.assertEqual(self._call("browser_eval", expression="document.querySelector('#n').textContent").strip(), "1")

        typed = self._call("browser_type", selector="#q", text="hello moch", submit=True)
        self.assertIn("Typed into", typed)
        tabs = self._call("browser_tab_list")
        self.assertIn("\"url\":", tabs)

    @unittest.skipUnless(_SITE, "needs the test site (MOCH_TEST_SITE_URL)")
    def test_an_image_result_survives_hermes_result_handling(self):
        self._call("browser_navigate", url=_SITE + "/")
        from tools.registry import registry

        raw = registry.dispatch(_PREFIX + "browser_screenshot", {})
        dumped = raw if isinstance(raw, str) else json.dumps(raw)
        self.assertIn("Screenshot of the visible tab", dumped)
        # Hermes saves image blocks to its media cache and hands the model a
        # MEDIA: reference (what its vision-capable providers expect).
        self.assertRegex(dumped, r"MEDIA:[^\"]+\.png", "the image block must reach the caller as a media reference, not be dropped")

    def test_tool_errors_arrive_as_errors_not_silences(self):
        from tools.registry import registry

        raw = registry.dispatch(_PREFIX + "browser_navigate", {"url": "file:///etc/passwd"})
        dumped = raw if isinstance(raw, str) else json.dumps(raw)
        self.assertIn("only http:// and https://", dumped, "the server's refusal reaches the model verbatim")


if __name__ == "__main__":
    unittest.main(verbosity=2)
