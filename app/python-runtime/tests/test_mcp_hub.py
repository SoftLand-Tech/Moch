#!/usr/bin/env python3
"""Tests for the shared MCP registry + per-thinker adapters.

Run: python3 app/python-runtime/tests/test_mcp_hub.py
"""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

_TESTS_DIR = Path(__file__).resolve().parent
_PY_RUNTIME = _TESTS_DIR.parent
if str(_PY_RUNTIME) not in sys.path:
    sys.path.insert(0, str(_PY_RUNTIME))

from moch import mcp_hub  # noqa: E402
from moch import rpc_mcp_hub  # noqa: E402


class FakeAdapter(mcp_hub.HarnessAdapter):
    def __init__(self, adapter_id: str, *, available: bool = True, fail: bool = False):
        self.id = adapter_id
        self._available = available
        self._fail = fail
        self.upserts: list[tuple[str, dict]] = []
        self.removes: list[str] = []
        self.synced: list[dict] = []

    def available(self) -> bool:
        return self._available

    def upsert(self, name, record):
        if self._fail:
            raise mcp_hub.AdapterError(f"{self.id} exploded")
        self.upserts.append((name, dict(record)))

    def remove(self, name):
        if self._fail:
            raise mcp_hub.AdapterError(f"{self.id} exploded")
        self.removes.append(name)

    def sync(self, servers):
        if self._fail:
            raise mcp_hub.AdapterError(f"{self.id} exploded")
        self.synced.append(dict(servers))


class HubBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        self._old_home = os.environ.get("HERMES_HOME")
        self._old_oc = os.environ.get("MOCH_OPENCODE_CONFIG")
        os.environ["HERMES_HOME"] = str(self.home)
        os.environ.pop("MOCH_OPENCODE_CONFIG", None)
        mcp_hub._reset_for_tests()
        self._registry = self.home / "mcp-hub.json"

    def tearDown(self):
        mcp_hub._reset_for_tests()
        if self._old_home is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = self._old_home
        if self._old_oc is None:
            os.environ.pop("MOCH_OPENCODE_CONFIG", None)
        else:
            os.environ["MOCH_OPENCODE_CONFIG"] = self._old_oc
        self._tmp.cleanup()

    def isolate_fake(self, *adapters: FakeAdapter) -> None:
        for adapter in adapters:
            mcp_hub.register_adapter(adapter, sync_existing=False)
        mcp_hub.unregister_adapter("hermes")
        mcp_hub.unregister_adapter("opencode")


class RegistryAndAdapterTests(HubBase):
    def test_upsert_remove_and_secret_rotation_fan_out_to_registered_adapters(self):
        first = FakeAdapter("first")
        second = FakeAdapter("second")
        self.isolate_fake(first, second)

        report = mcp_hub.upsert_server(
            "ctx",
            {"url": "https://ctx/mcp", "headers": {"Authorization": "Bearer ${MCP_CTX_API_KEY}"}},
        )
        self.assertEqual(report["first"], {"ok": True})
        self.assertEqual(report["second"], {"ok": True})
        self.assertEqual(len(first.upserts), 1)
        self.assertEqual(len(second.upserts), 1)
        self.assertTrue(self._registry.exists())
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(self._registry.stat().st_mode), 0o600)
        data = json.loads(self._registry.read_text())
        self.assertEqual(data["schema"], 1)
        self.assertEqual(data["servers"]["ctx"]["config"]["url"], "https://ctx/mcp")

        report = mcp_hub.set_server_secret("ctx", "MCP_CTX_API_KEY", "sk-1", {"url": "https://ctx/mcp"})
        self.assertTrue(report["first"]["ok"])
        stored = json.loads(self._registry.read_text())
        self.assertEqual(stored["servers"]["ctx"]["secrets"]["MCP_CTX_API_KEY"], "sk-1")

        # A config re-save keeps secrets unless explicitly replaced.
        mcp_hub.upsert_server("ctx", {"url": "https://ctx/v2"})
        stored = json.loads(self._registry.read_text())
        self.assertEqual(stored["servers"]["ctx"]["secrets"]["MCP_CTX_API_KEY"], "sk-1")

        mcp_hub.remove_server("ctx")
        self.assertEqual(first.removes, ["ctx"])
        self.assertEqual(second.removes, ["ctx"])
        stored = json.loads(self._registry.read_text())
        self.assertEqual(stored["servers"], {})

    def test_skip_adapters_and_failure_isolation(self):
        hermes = FakeAdapter("hermes")
        healthy = FakeAdapter("healthy")
        broken = FakeAdapter("broken", fail=True)
        self.isolate_fake(hermes, healthy, broken)

        report = mcp_hub.upsert_server("srv", {"url": "https://s/mcp"}, skip_adapters={"hermes"})
        self.assertNotIn("hermes", report)
        self.assertEqual(hermes.upserts, [])
        self.assertEqual(report["healthy"], {"ok": True})
        self.assertFalse(report["broken"]["ok"])
        self.assertIn("exploded", report["broken"]["error"])

        skipped = FakeAdapter("later", available=False)
        mcp_hub.register_adapter(skipped, sync_existing=False)
        report = mcp_hub.upsert_server("srv", {"url": "https://s/mcp"})
        self.assertEqual(report["later"], {"ok": True, "skipped": True})
        self.assertEqual(skipped.upserts, [])

    def test_sync_all_reprojects_every_registered_harness(self):
        first = FakeAdapter("first")
        self.isolate_fake(first)
        mcp_hub.upsert_server("a", {"url": "https://a/mcp"})
        first.synced.clear()
        report = mcp_hub.sync_all()
        self.assertTrue(report["first"]["ok"])
        self.assertEqual(report["first"]["servers"], 1)
        self.assertEqual(list(first.synced[0]), ["a"])

    def test_status_lists_servers_and_harnesses(self):
        self.isolate_fake(FakeAdapter("future"))
        mcp_hub.upsert_server("a", {"url": "https://a/mcp"})
        st = mcp_hub.status()
        self.assertTrue(st["ok"])
        self.assertEqual(st["servers"], ["a"])
        self.assertTrue(st["harnesses"]["future"]["available"])


class OpenCodeAdapterTests(HubBase):
    def setUp(self):
        super().setUp()
        self.oc_config = self.home / "rootfs" / "root" / ".config" / "opencode" / "opencode.json"
        os.environ["MOCH_OPENCODE_CONFIG"] = str(self.oc_config)
        self.adapter = mcp_hub.OpenCodeAdapter()

    def test_upsert_remote_keeps_user_config_and_uses_v2_servers_shape(self):
        self.oc_config.parent.mkdir(parents=True, exist_ok=True)
        self.oc_config.write_text(
            json.dumps({
                "theme": "dark",
                "mcp": {
                    "timeout": {"startup": 45000},
                    "servers": {"mine": {"type": "local", "command": ["tool"]}},
                    "old-flat": {"type": "remote", "url": "https://old/mcp"},
                },
            })
        )
        self.adapter.upsert(
            "ctx",
            {
                "config": {
                    "url": "https://ctx/mcp",
                    "headers": {"Authorization": "Bearer ${MCP_CTX_API_KEY}"},
                },
                "secrets": {"MCP_CTX_API_KEY": "sk-live"},
            },
        )
        doc = json.loads(self.oc_config.read_text())
        self.assertEqual(doc["theme"], "dark")
        self.assertEqual(doc["mcp"]["timeout"]["startup"], 45000)
        self.assertEqual(doc["mcp"]["servers"]["mine"]["command"], ["tool"])
        self.assertIn("old-flat", doc["mcp"]["servers"])
        self.assertNotIn("old-flat", doc["mcp"])
        entry = doc["mcp"]["servers"]["ctx"]
        self.assertEqual(entry["type"], "remote")
        self.assertEqual(entry["url"], "https://ctx/mcp")
        self.assertEqual(entry["oauth"], False)
        self.assertEqual(entry["headers"]["Authorization"], "Bearer sk-live")
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(self.oc_config.stat().st_mode), 0o600)

    def test_local_server_maps_command_args_and_environment(self):
        self.adapter.upsert(
            "local",
            {
                "config": {
                    "command": "npx",
                    "args": ["-y", "pkg"],
                    "env": {"LOG": "debug", "KEY": "${MCP_LOCAL_API_KEY}"},
                    "enabled": False,
                },
                "secrets": {"MCP_LOCAL_API_KEY": "s3cret"},
            },
        )
        entry = json.loads(self.oc_config.read_text())["mcp"]["servers"]["local"]
        self.assertEqual(entry["type"], "local")
        self.assertEqual(entry["command"], ["npx", "-y", "pkg"])
        self.assertEqual(entry["environment"], {"LOG": "debug", "KEY": "s3cret"})
        self.assertEqual(entry["disabled"], True)

    def test_remove_keeps_other_entries_and_invalid_json_is_refused(self):
        self.adapter.upsert("one", {"config": {"url": "https://one/mcp"}, "secrets": {}})
        self.adapter.upsert("two", {"config": {"url": "https://two/mcp"}, "secrets": {}})
        self.adapter.remove("one")
        servers = json.loads(self.oc_config.read_text())["mcp"]["servers"]
        self.assertNotIn("one", servers)
        self.assertIn("two", servers)

        self.oc_config.write_text("{not json")
        with self.assertRaises(mcp_hub.AdapterError):
            self.adapter.upsert("three", {"config": {"url": "https://three/mcp"}, "secrets": {}})
        self.assertEqual(self.oc_config.read_text(), "{not json")

    def test_oauth_access_token_is_projected_as_bearer_header_without_reoauth(self):
        self.adapter.upsert("vercel", {
            "config": {"url": "https://mcp.vercel.com", "auth": "oauth", "enabled": True},
            "secrets": {"MCP_VERCEL_OAUTH_TOKEN": "tok-live"},
        })
        entry = json.loads(self.oc_config.read_text())["mcp"]["servers"]["vercel"]
        self.assertEqual(entry["url"], "https://mcp.vercel.com")
        self.assertEqual(entry["headers"]["Authorization"], "Bearer tok-live")
        self.assertEqual(entry["oauth"], False)

        self.adapter.upsert("pending", {
            "config": {"url": "https://mcp.pending.com", "auth": "oauth", "enabled": True},
            "secrets": {},
        })
        pending = json.loads(self.oc_config.read_text())["mcp"]["servers"]["pending"]
        self.assertNotIn("headers", pending)
        self.assertNotIn("oauth", pending)

    def test_read_oauth_access_token_reads_fresh_and_skips_expired(self):
        token_dir = self.home / "mcp-tokens"
        token_dir.mkdir(parents=True)
        token_file = token_dir / "vercel.json"
        token_file.write_text(json.dumps({"access_token": "fresh-token", "expires_at": 9_999_999_999}))
        self.assertEqual(mcp_hub.read_oauth_access_token("vercel"), "fresh-token")
        token_file.write_text(json.dumps({"access_token": "old-token", "expires_at": 1}))
        self.assertIsNone(mcp_hub.read_oauth_access_token("vercel"))

    def test_without_guest_or_override_adapter_is_unavailable(self):
        os.environ.pop("MOCH_OPENCODE_CONFIG", None)
        self.assertFalse(mcp_hub.OpenCodeAdapter().available())
        (self.home / "linux" / "rootfs").mkdir(parents=True)
        self.assertTrue(mcp_hub.OpenCodeAdapter().available())


class HermesAdapterTests(HubBase):
    def test_projects_config_and_secrets_through_hermes_helpers(self):
        state = {"config": {}, "env": {}}
        hc = types.ModuleType("hermes_cli.config")
        hc.get_env_value = lambda key: state["env"].get(key)

        def save_env(key, value):
            state["env"][key] = value

        hc.save_env_value = save_env
        mc = types.ModuleType("hermes_cli.mcp_config")
        mc._get_mcp_servers = lambda: state["config"]

        def save_server(name, cfg):
            state["config"][name] = dict(cfg)
            return True

        mc._save_mcp_server = save_server
        mc._remove_mcp_server = lambda name: bool(state["config"].pop(name, None))
        pkg = types.ModuleType("hermes_cli")
        pkg.config = hc
        pkg.mcp_config = mc
        with mock.patch.dict(sys.modules, {
            "hermes_cli": pkg,
            "hermes_cli.config": hc,
            "hermes_cli.mcp_config": mc,
        }):
            adapter = mcp_hub.HermesAdapter()
            adapter.upsert("ctx", {
                "config": {"url": "https://ctx/mcp", "headers": {"Authorization": "Bearer ${MCP_CTX_API_KEY}"}},
                "secrets": {"MCP_CTX_API_KEY": "sk"},
            })
            self.assertEqual(state["env"]["MCP_CTX_API_KEY"], "sk")
            self.assertEqual(state["config"]["ctx"]["url"], "https://ctx/mcp")
            adapter.remove("ctx")
            self.assertEqual(state["config"], {})


class RpcWrapperTests(HubBase):
    def setUp(self):
        super().setUp()
        rpc_mcp_hub._REGISTERED = False
        self.state = {
            "config": {},
            "env": {},
            "calls": [],
        }

        fake_mc = types.ModuleType("hermes_cli.mcp_config")

        def get_servers():
            return self.state["config"]

        def save_server(name, cfg):
            self.state["config"][name] = cfg
            return True

        def remove_server(name):
            return self.state["config"].pop(name, None) is not None

        fake_mc._get_mcp_servers = get_servers
        fake_mc._save_mcp_server = save_server
        fake_mc._remove_mcp_server = remove_server
        fake_mc._env_key_for_server = mcp_hub.default_env_key
        fake_mc._strip_bearer_prefix = rpc_mcp_hub._strip_bearer
        fake_hc = types.ModuleType("hermes_cli.config")
        fake_hc.get_env_value = lambda key: self.state["env"].get(key)

        def save_env(key, value):
            self.state["env"][key] = value

        fake_hc.save_env_value = save_env
        self.fake_pkg = types.ModuleType("hermes_cli")
        self.fake_pkg.mcp_config = fake_mc
        self.fake_pkg.config = fake_hc
        self.mod_patch = mock.patch.dict(sys.modules, {
            "hermes_cli": self.fake_pkg,
            "hermes_cli.mcp_config": fake_mc,
            "hermes_cli.config": fake_hc,
        })
        self.mod_patch.start()
        self.fake_mc = fake_mc
        self.fake_hc = fake_hc
        self.adapter = FakeAdapter("future")
        self.isolate_fake(self.adapter)

        def add(rid, params):
            name = params["name"]
            self.state["calls"].append(("add", name))
            cfg = dict(params.get("config") or {})
            token = params.get("bearer_token")
            if token:
                key = mcp_hub.default_env_key(name)
                self.state["env"][key] = rpc_mcp_hub._strip_bearer(token)
                cfg["headers"] = {"Authorization": f"Bearer ${{{key}}}"}
            cfg.setdefault("enabled", True)
            self.state["config"][name] = cfg
            return {"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "name": name,
                                                           "server": {"name": name, "url": cfg.get("url"),
                                                                      "command": cfg.get("command"),
                                                                      "args": cfg.get("args", []),
                                                                      "env": sorted((cfg.get("env") or {}).keys()),
                                                                      "enabled": True, "auth": None, "tools": None}}}

        def set_key(rid, params):
            name = params["name"]
            self.state["calls"].append(("set_key", name))
            value = params["value"]
            cfg = self.state["config"][name]
            env_var = params.get("env_var") or mcp_hub.default_env_key(name)
            if cfg.get("url"):
                value = rpc_mcp_hub._strip_bearer(value)
                self.state["env"][env_var] = value
                cfg["headers"] = {"Authorization": f"Bearer ${{{env_var}}}"}
            else:
                self.state["env"][env_var] = value
                cfg.setdefault("env", {})[env_var] = f"${{{env_var}}}"
            return {"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "name": name, "env_var": env_var,
                                                           "server": {"name": name, "auth": None}}}

        def remove(rid, params):
            name = params["name"]
            self.state["calls"].append(("remove", name))
            ok = self.fake_mc._remove_mcp_server(name)
            if not ok:
                return {"jsonrpc": "2.0", "id": rid, "error": {"code": 4064, "message": "not found"}}
            return {"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "removed": True}}

        def oauth_poll(rid, params):
            return {"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "status": "approved"}}

        self.registry = types.SimpleNamespace(_methods={
            "mcp.servers.add": add,
            "mcp.servers.set_api_key": set_key,
            "mcp.servers.remove": remove,
            "mcp.servers.oauth.poll": oauth_poll,
        })
        self.assertTrue(rpc_mcp_hub.install(self.registry))

    def tearDown(self):
        self.mod_patch.stop()
        rpc_mcp_hub._REGISTERED = False
        super().tearDown()

    def test_add_registers_remote_server_and_bearer_in_shared_registry(self):
        out = self.registry._methods["mcp.servers.add"](
            1, {"name": "ctx", "config": {"url": "https://ctx/mcp"}, "bearer_token": "Bearer sk-1"}
        )
        self.assertTrue(out["result"]["ok"])
        record = json.loads(self._registry.read_text())["servers"]["ctx"]
        self.assertEqual(record["config"]["headers"]["Authorization"], "Bearer ${MCP_CTX_API_KEY}")
        self.assertEqual(record["secrets"]["MCP_CTX_API_KEY"], "sk-1")
        self.assertEqual(self.adapter.upserts[0][0], "ctx")
        self.assertEqual(self.adapter.upserts[0][1]["secrets"]["MCP_CTX_API_KEY"], "sk-1")

    def test_set_api_key_rotates_the_synced_secret(self):
        self.registry._methods["mcp.servers.add"](1, {"name": "ctx", "config": {"url": "https://ctx/mcp"}})
        out = self.registry._methods["mcp.servers.set_api_key"](2, {"name": "ctx", "value": "Bearer sk-2"})
        self.assertTrue(out["result"]["ok"])
        record = json.loads(self._registry.read_text())["servers"]["ctx"]
        self.assertEqual(record["secrets"]["MCP_CTX_API_KEY"], "sk-2")
        latest = self.adapter.upserts[-1][1]
        self.assertEqual(latest["secrets"]["MCP_CTX_API_KEY"], "sk-2")

    def test_stdio_key_is_stored_verbatim_in_environment(self):
        self.registry._methods["mcp.servers.add"](1, {"name": "local", "config": {"command": "npx", "args": ["-y", "x"]}})
        out = self.registry._methods["mcp.servers.set_api_key"](2, {"name": "local", "value": "raw-value"})
        self.assertTrue(out["result"]["ok"])
        record = json.loads(self._registry.read_text())["servers"]["local"]
        self.assertEqual(record["secrets"]["MCP_LOCAL_API_KEY"], "raw-value")
        self.assertEqual(record["config"]["env"]["MCP_LOCAL_API_KEY"], "${MCP_LOCAL_API_KEY}")

    def test_remove_prunes_registry_and_projects_to_other_harnesses(self):
        self.registry._methods["mcp.servers.add"](1, {"name": "ctx", "config": {"url": "https://ctx/mcp"}})
        out = self.registry._methods["mcp.servers.remove"](2, {"name": "ctx"})
        self.assertTrue(out["result"]["ok"])
        self.assertEqual(json.loads(self._registry.read_text())["servers"], {})
        self.assertEqual(self.adapter.removes, ["ctx"])

    def test_error_responses_do_not_touch_the_hub(self):
        out = self.registry._methods["mcp.servers.remove"](1, {"name": "missing"})
        self.assertIn("error", out)
        self.assertFalse(self._registry.exists())
        self.assertEqual(self.adapter.removes, [])

    def test_hub_failure_never_changes_the_rpc_response(self):
        with mock.patch.object(mcp_hub, "upsert_server", side_effect=RuntimeError("hub down")):
            out = self.registry._methods["mcp.servers.add"](
                1, {"name": "ctx", "config": {"url": "https://ctx/mcp"}}
            )
        self.assertTrue(out["result"]["ok"])
        self.assertEqual(out["result"]["name"], "ctx")

    def test_diagnostic_rpcs_registered(self):
        self.assertIn("moch.mcpHub.status", self.registry._methods)
        self.assertIn("moch.mcpHub.sync", self.registry._methods)
        status = self.registry._methods["moch.mcpHub.status"](1, {})
        self.assertTrue(status["result"]["ok"])
        sync = self.registry._methods["moch.mcpHub.sync"](2, {})
        self.assertTrue(sync["result"]["ok"])

    def test_existing_hermes_oauth_server_is_imported_with_token_for_other_thinkers(self):
        self.state["config"]["vercel"] = {
            "url": "https://mcp.vercel.com", "auth": "oauth", "enabled": True,
        }
        token_dir = self.home / "mcp-tokens"
        token_dir.mkdir(parents=True)
        (token_dir / "vercel.json").write_text(json.dumps({
            "access_token": "vercel-access-token", "expires_at": 9_999_999_999,
        }))
        rpc_mcp_hub.sync_hermes_servers_to_hub()
        record = json.loads(self._registry.read_text())["servers"]["vercel"]
        self.assertEqual(record["config"]["auth"], "oauth")
        self.assertEqual(record["secrets"]["MCP_VERCEL_OAUTH_TOKEN"], "vercel-access-token")
        latest = self.adapter.upserts[-1]
        self.assertEqual(latest[0], "vercel")
        self.assertEqual(latest[1]["secrets"]["MCP_VERCEL_OAUTH_TOKEN"], "vercel-access-token")

    def test_oauth_poll_approval_projects_the_new_token_to_the_hub(self):
        self.state["config"]["vercel"] = {
            "url": "https://mcp.vercel.com", "auth": "oauth", "enabled": True,
        }
        token_dir = self.home / "mcp-tokens"
        token_dir.mkdir(parents=True)
        (token_dir / "vercel.json").write_text(json.dumps({
            "access_token": "approved-token", "expires_at": 9_999_999_999,
        }))
        out = self.registry._methods["mcp.servers.oauth.poll"](
            7, {"name": "vercel", "session_id": "s"}
        )
        self.assertEqual(out["result"]["status"], "approved")
        record = json.loads(self._registry.read_text())["servers"]["vercel"]
        self.assertEqual(record["secrets"]["MCP_VERCEL_OAUTH_TOKEN"], "approved-token")


class HostServerProjectionTests(HubBase):
    def test_sync_host_servers_projects_only_host_marked_records(self):
        fake = FakeAdapter("fake-harness")
        self.isolate_fake(fake)
        self._registry.write_text(
            json.dumps(
                {
                    "schema": 1,
                    "servers": {
                        "moch-mobile": {
                            "config": {"url": "http://127.0.0.1:9339/abc", "enabled": True},
                            "secrets": {},
                            "host": True,
                        },
                        "user-connector": {
                            "config": {"url": "https://user.example/mcp"},
                            "secrets": {},
                        },
                    },
                }
            )
        )
        report = mcp_hub.sync_host_servers()
        self.assertTrue(report["fake-harness"]["ok"])
        self.assertEqual(len(fake.synced), 1)
        self.assertEqual(sorted(fake.synced[0].keys()), ["moch-mobile"])
        self.assertEqual(fake.synced[0]["moch-mobile"]["host"], True)
        self.assertNotIn("user-connector", fake.synced[0])

    def test_sync_host_servers_is_a_noop_without_host_records(self):
        fake = FakeAdapter("fake-harness")
        self.isolate_fake(fake)
        self._registry.write_text(
            json.dumps({"schema": 1, "servers": {"u": {"config": {"url": "https://u/mcp"}, "secrets": {}}}})
        )
        self.assertEqual(mcp_hub.sync_host_servers(), {})
        self.assertEqual(fake.synced, [])



if __name__ == "__main__":
    unittest.main(verbosity=2)
