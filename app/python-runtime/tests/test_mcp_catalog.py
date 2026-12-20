#!/usr/bin/env python3
"""MCP catalog tests: bundled manifests are valid and seeded into the app home.

Run: python3 app/python-runtime/tests/test_mcp_catalog.py
"""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_TESTS_DIR = Path(__file__).resolve().parent
_PY_RUNTIME = _TESTS_DIR.parent
_HERMES_SRC = _PY_RUNTIME.parent / "hermes-src"
for _p in (str(_PY_RUNTIME), str(_HERMES_SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)


class CatalogContentTests(unittest.TestCase):
    def test_bundled_catalog_has_at_least_50_valid_entries_and_all_auth_kinds(self):
        from hermes_cli import mcp_catalog

        root = _HERMES_SRC / "optional-mcps"
        with mock.patch.object(mcp_catalog, "_catalog_root", return_value=root):
            entries = mcp_catalog.list_catalog()
            diagnostics = mcp_catalog.catalog_diagnostics()
        self.assertGreaterEqual(len(entries), 50)
        self.assertEqual(diagnostics, [])
        names = {e.name for e in entries}
        for expected in ("notion", "linear", "figma", "stripe", "context7", "github"):
            self.assertIn(expected, names)
        kinds = {e.auth.type for e in entries}
        self.assertEqual(kinds, {"oauth", "none", "api_key"}, "catalog must cover all three connection kinds")
        for entry in entries:
            self.assertEqual(entry.transport.type, "http")
            self.assertTrue(entry.transport.url.startswith(("http://", "https://")), entry.name)
            if entry.auth.type == "api_key":
                required_key = f"MCP_{entry.name.upper().replace('-', '_')}_API_KEY"
                self.assertIn(required_key, {spec.name for spec in entry.auth.env})

    def test_bundled_entries_are_seeded_into_home_without_overwriting_hand_dropped(self):
        from moch import hermes_boot

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            home = tmp_path / ".hermes"
            vendored = tmp_path / "vendor"
            bundled = vendored / "optional-mcps"
            for name in ("airtable", "notion"):
                entry = bundled / name
                entry.mkdir(parents=True)
                (entry / "manifest.yaml").write_text(f"manifest_version: 1\nname: {name}\n")
            (bundled / "not-an-entry").mkdir(parents=True)
            hand = home / "optional-mcps" / "airtable"
            hand.mkdir(parents=True)
            (hand / "manifest.yaml").write_text("name: hand-dropped\n")

            old = {k: os.environ.get(k) for k in ("HERMES_HOME", "HERMES_OPTIONAL_MCPS")}
            try:
                os.environ["HERMES_HOME"] = str(home)
                os.environ.pop("HERMES_OPTIONAL_MCPS", None)
                with mock.patch.object(hermes_boot, "_vendored_root", return_value=vendored):
                    hermes_boot._prepare_home(home)
                self.assertEqual(
                    (hand / "manifest.yaml").read_text(), "name: hand-dropped\n",
                    "a hand-dropped manifest must not be overwritten",
                )
                seeded = home / "optional-mcps" / "notion" / "manifest.yaml"
                self.assertTrue(seeded.is_file())
                self.assertFalse((home / "optional-mcps" / "not-an-entry").exists())
                self.assertEqual(os.environ.get("HERMES_OPTIONAL_MCPS"), str(home / "optional-mcps"))
            finally:
                for key, val in old.items():
                    if val is None:
                        os.environ.pop(key, None)
                    else:
                        os.environ[key] = val


if __name__ == "__main__":
    unittest.main(verbosity=2)
