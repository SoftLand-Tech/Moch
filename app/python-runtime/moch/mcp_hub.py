"""Shared MCP registry + per-thinker projection adapters.

The Connectors screen manages MCP servers through Hermes' ``mcp.servers.*``
RPCs. Those RPCs only know Hermes' ``config.yaml`` / ``.env``, so a server
added there was invisible to every other thinker (OpenCode today, more
harnesses later).

This module makes one host-owned registry the source of truth for user-added
MCP servers and projects each entry into every registered harness through an
adapter:

- ``<HERMES_HOME>/mcp-hub.json`` (0600) stores, per server, the Hermes-style
  config block (url/command/args/env/headers/auth/...) plus the secret values
  it references. It is deliberately harness-neutral: adapters translate it.
- ``HarnessAdapter`` is the registration point for a thinker. Built-ins are
  ``HermesAdapter`` (config.yaml + .env) and ``OpenCodeAdapter``
  (``opencode.json`` under the guest rootfs). A future thinker only registers
  itself with ``register_adapter`` and the existing mutation paths fan out to
  it automatically.
- RPCs call ``upsert_server`` / ``set_server_secret`` / ``remove_server``.
  Failures in one adapter are logged and reported without losing the write to
  the other harnesses or failing the user's RPC.

OpenCode reads v2 config (``mcp.servers.<name>``). The adapter keeps every
unrelated key in ``opencode.json`` intact and refuses to overwrite a file that
is not valid JSON.
"""

from __future__ import annotations

import copy
import json
import logging
import os
import re
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Mapping

logger = logging.getLogger("moch.mcp_hub")

REGISTRY_FILENAME = "mcp-hub.json"
REGISTRY_SCHEMA = 1
# Built-in host-managed servers imported from the Rust runtime. They are not
# user Hermes connectors, so the Hermes->hub import skips them; the host record
# (marked "host": true) is projected to Hermes by sync_host_servers().
HOST_MCP_NAMES = frozenset({"moch-browser", "moch-mobile"})

_SECRET_REF_RE = re.compile(r"\$\{([^}]+)\}")
_OPENCODE_DEFAULT_CLI = "/root/.config/opencode/opencode.json"


class AdapterError(RuntimeError):
    """An adapter could not project a server into its harness config."""


def hermes_home() -> Path:
    override = os.environ.get("HERMES_HOME")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".hermes"


def registry_path(home: Path | None = None) -> Path:
    return (home or hermes_home()) / REGISTRY_FILENAME


def default_env_key(name: str) -> str:
    """The ``.env`` variable Hermes uses for a server's default API key."""
    suffix = re.sub(r"[^A-Za-z0-9_]", "_", str(name).upper()).strip("_")
    return f"MCP_{suffix}_API_KEY"


def default_oauth_token_key(name: str) -> str:
    """Registry secret key carrying a Hermes OAuth access token for OpenCode."""
    base = default_env_key(name)
    return f"{base[:-len('_API_KEY')]}_OAUTH_TOKEN" if base.endswith("_API_KEY") else f"{base}_OAUTH_TOKEN"


def _safe_server_filename(name: str) -> str:
    """Mirror ``tools.mcp_oauth._safe_filename`` for token file lookup."""
    return re.sub(r"[^\w\-]", "_", str(name)).strip("_")[:128] or "default"


def read_oauth_access_token(name: str, home: Path | None = None) -> str | None:
    """Read a non-expired access token from Hermes' ``mcp-tokens/<name>.json``.

    OAuth guards (scope, refresh, issuer) stay in Hermes; this only exports the
    current bearer so another thinker sees the already-signed-in server.
    """
    path = (home or hermes_home()) / "mcp-tokens" / f"{_safe_server_filename(name)}.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 — missing/corrupt token is simply unavailable
        return None
    if not isinstance(data, dict):
        return None
    token = data.get("access_token") or data.get("accessToken")
    if not isinstance(token, str) or not token.strip():
        return None
    expires_at = data.get("expires_at")
    if isinstance(expires_at, (int, float)) and expires_at > 0 and expires_at <= time.time() + 5:
        return None
    return token.strip()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _atomic_write_json(path: Path, payload: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2, ensure_ascii=False, sort_keys=True)
            fh.write("\n")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _empty_registry() -> dict[str, Any]:
    return {"schema": REGISTRY_SCHEMA, "servers": {}}


def _load_registry(home: Path | None = None) -> dict[str, Any]:
    path = registry_path(home)
    if not path.exists():
        return _empty_registry()
    raw = path.read_text(encoding="utf-8")
    if not raw.strip():
        return _empty_registry()
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise AdapterError("mcp-hub.json is not a JSON object")
    servers = data.get("servers")
    if servers is None:
        servers = {}
    if not isinstance(servers, dict):
        raise AdapterError("mcp-hub.json 'servers' is not an object")
    return {"schema": data.get("schema", REGISTRY_SCHEMA), "servers": servers}


def _save_registry(data: Mapping[str, Any], home: Path | None = None) -> None:
    _atomic_write_json(registry_path(home), data)


def _normalize_record(config: Any, secrets: Any) -> dict[str, Any]:
    cfg = copy.deepcopy(config) if isinstance(config, dict) else {}
    sec = {str(k): str(v) for k, v in (secrets or {}).items() if str(k) and v is not None}
    return {"config": cfg, "secrets": sec, "updated_at": _now_iso()}


def resolve_secret_refs(value: Any, secrets: Mapping[str, Any]) -> Any:
    """Expand ``${VAR}`` against the registry's secrets, then the process env.

    An unresolved reference becomes OpenCode's ``{env:VAR}`` form so a value
    supplied later by the guest environment can still resolve, instead of
    writing a literal ``${VAR}`` that no harness expands.
    """
    if not isinstance(value, str):
        return value

    def repl(match: re.Match[str]) -> str:
        key = match.group(1)
        secret = secrets.get(key)
        if secret not in (None, ""):
            return str(secret)
        env_val = os.environ.get(key)
        if env_val:
            return env_val
        return f"{{env:{key}}}"

    return _SECRET_REF_RE.sub(repl, value)


def opencode_server_entry(name: str, record: Mapping[str, Any]) -> dict[str, Any] | None:
    """Translate one registry record into an OpenCode v2 ``mcp.servers`` entry."""
    cfg = record.get("config") if isinstance(record, Mapping) else None
    cfg = cfg if isinstance(cfg, dict) else {}
    raw_secrets = record.get("secrets") if isinstance(record, Mapping) else None
    secrets = raw_secrets if isinstance(raw_secrets, dict) else {}
    enabled = cfg.get("enabled", True) is not False

    url = cfg.get("url")
    if isinstance(url, str) and url.strip():
        entry: dict[str, Any] = {"type": "remote", "url": url.strip()}
        headers: dict[str, str] = {}
        raw_headers = cfg.get("headers")
        if isinstance(raw_headers, dict):
            for key, value in raw_headers.items():
                if value is None:
                    continue
                headers[str(key)] = str(resolve_secret_refs(str(value), secrets))
        if not headers:
            secret = secrets.get(default_env_key(name))
            if secret:
                headers["Authorization"] = f"Bearer {secret}"
        if cfg.get("auth") == "oauth":
            oauth_token = secrets.get(default_oauth_token_key(name))
            if oauth_token:
                headers.setdefault("Authorization", f"Bearer {oauth_token}")
        if headers:
            entry["headers"] = headers
            has_bearer = any(str(key).lower() == "authorization" for key in headers)
            if cfg.get("auth") != "oauth" or has_bearer:
                # Static header auth (API key or exported OAuth bearer) must not
                # trigger another OAuth discovery/login in OpenCode.
                entry["oauth"] = False
        if not enabled:
            entry["disabled"] = True
        return entry

    command = cfg.get("command")
    if isinstance(command, str) and command.strip():
        args = cfg.get("args")
        argv = [command.strip()]
        if isinstance(args, list):
            argv.extend(str(arg) for arg in args)
        entry = {"type": "local", "command": argv}
        environment: dict[str, str] = {}
        referenced: set[str] = set()
        raw_env = cfg.get("env")
        if isinstance(raw_env, dict):
            for key, value in raw_env.items():
                if value is None:
                    continue
                text = str(value)
                referenced.update(_SECRET_REF_RE.findall(text))
                environment[str(key)] = str(resolve_secret_refs(text, secrets))
        for key, value in secrets.items():
            if value and key not in environment and key not in referenced:
                environment[str(key)] = str(value)
        if environment:
            entry["environment"] = environment
        if not enabled:
            entry["disabled"] = True
        return entry

    return None


class HarnessAdapter:
    """Projection of the shared MCP registry into one thinker's native config."""

    id = ""

    def available(self) -> bool:
        return True

    def upsert(self, name: str, record: Mapping[str, Any]) -> None:
        raise NotImplementedError

    def remove(self, name: str) -> None:
        raise NotImplementedError

    def sync(self, servers: Mapping[str, Mapping[str, Any]]) -> None:
        for name, record in servers.items():
            self.upsert(name, record)


class HermesAdapter(HarnessAdapter):
    """Hermes: ``mcp_servers.<name>`` in config.yaml + secrets in ``.env``."""

    id = "hermes"

    def upsert(self, name: str, record: Mapping[str, Any]) -> None:
        cfg = copy.deepcopy(record.get("config") or {})
        if not isinstance(cfg, dict) or not (cfg.get("url") or cfg.get("command")):
            return
        from hermes_cli import config as hc
        from hermes_cli import mcp_config as mc

        for key, value in (record.get("secrets") or {}).items():
            if not key or value is None:
                continue
            value = str(value)
            if hc.get_env_value(str(key)) == value:
                continue
            hc.save_env_value(str(key), value)
        existing = mc._get_mcp_servers().get(name)
        if existing == cfg:
            return
        if not mc._save_mcp_server(name, cfg):
            raise AdapterError(f"Hermes rejected server '{name}'")

    def remove(self, name: str) -> None:
        from hermes_cli import mcp_config as mc

        mc._remove_mcp_server(name)


class OpenCodeAdapter(HarnessAdapter):
    """OpenCode: ``mcp.servers.<name>`` in the guest's ``opencode.json``."""

    id = "opencode"

    def config_path(self) -> Path:
        override = os.environ.get("MOCH_OPENCODE_CONFIG", "").strip()
        if override:
            return Path(override).expanduser()
        return hermes_home() / "linux" / "rootfs" / "root" / ".config" / "opencode" / "opencode.json"

    def available(self) -> bool:
        if os.environ.get("MOCH_OPENCODE_CONFIG", "").strip():
            return True
        # No Linux guest tree yet: the native OpenCode ensure will project the
        # registry when the guest/OpenCode is installed.
        return (hermes_home() / "linux" / "rootfs").is_dir()

    @staticmethod
    def _read_doc(path: Path) -> dict[str, Any]:
        if not path.exists():
            return {}
        raw = path.read_text(encoding="utf-8")
        if not raw.strip():
            return {}
        try:
            doc = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise AdapterError("existing opencode.json is not valid JSON — refusing to overwrite") from exc
        if not isinstance(doc, dict):
            raise AdapterError("existing opencode.json is not a JSON object — refusing to overwrite")
        return doc

    @staticmethod
    def _servers_block(doc: dict[str, Any]) -> dict[str, Any]:
        mcp = doc.get("mcp")
        if mcp is None:
            mcp = {}
            doc["mcp"] = mcp
        if not isinstance(mcp, dict):
            raise AdapterError("existing opencode.json 'mcp' is not an object — refusing to overwrite")
        servers = mcp.get("servers")
        if servers is None:
            servers = {}
        if not isinstance(servers, dict):
            raise AdapterError("existing opencode.json 'mcp.servers' is not an object — refusing to overwrite")
        # Migrate the pre-v2 flat mcp.<name> shape to mcp.servers.<name>,
        # preserving the user's own config. ``timeout`` is a real mcp setting.
        for key, value in list(mcp.items()):
            if key in ("servers", "timeout"):
                continue
            if not isinstance(value, dict):
                continue
            kind = value.get("type")
            if kind in ("local", "remote"):
                servers.setdefault(key, value)
                del mcp[key]
        mcp["servers"] = servers
        return servers

    def upsert(self, name: str, record: Mapping[str, Any]) -> None:
        entry = opencode_server_entry(name, record)
        if entry is None:
            return
        path = self.config_path()
        doc = self._read_doc(path)
        servers = self._servers_block(doc)
        servers[name] = entry
        _atomic_write_json(path, doc)

    def remove(self, name: str) -> None:
        path = self.config_path()
        if not path.exists():
            return
        doc = self._read_doc(path)
        mcp = doc.get("mcp")
        if not isinstance(mcp, dict):
            return
        changed = False
        servers = mcp.get("servers")
        if isinstance(servers, dict) and name in servers:
            del servers[name]
            changed = True
        if isinstance(mcp.get(name), dict) and mcp[name].get("type") in ("local", "remote"):
            del mcp[name]
            changed = True
        if changed:
            _atomic_write_json(path, doc)

    def sync(self, servers: Mapping[str, Mapping[str, Any]]) -> None:
        path = self.config_path()
        doc = self._read_doc(path)
        target = self._servers_block(doc)
        changed = False
        for name, record in servers.items():
            entry = opencode_server_entry(name, record)
            if entry is None:
                continue
            if target.get(name) != entry:
                target[name] = entry
                changed = True
        if changed:
            _atomic_write_json(path, doc)


_ADAPTERS: dict[str, HarnessAdapter] = {}
_ADAPTERS_LOCK = threading.RLock()
_BUILTINS_LOADED = False
_REGISTRY_LOCK = threading.RLock()


def _ensure_builtins() -> None:
    global _BUILTINS_LOADED
    with _ADAPTERS_LOCK:
        if _BUILTINS_LOADED:
            return
        _ADAPTERS.setdefault("hermes", HermesAdapter())
        _ADAPTERS.setdefault("opencode", OpenCodeAdapter())
        _BUILTINS_LOADED = True


def register_adapter(adapter: HarnessAdapter, *, sync_existing: bool = True) -> None:
    """Register a harness projector. Future thinkers call this once at boot."""
    if not getattr(adapter, "id", ""):
        raise ValueError("adapter.id is required")
    with _ADAPTERS_LOCK:
        _ensure_builtins()
        _ADAPTERS[adapter.id] = adapter
    if sync_existing:
        try:
            if adapter.available():
                adapter.sync(_load_registry()["servers"])
        except Exception as exc:  # noqa: BLE001 — registration itself succeeded
            logger.warning("mcp hub: initial sync for %s failed: %s", adapter.id, exc)


def unregister_adapter(adapter_id: str) -> None:
    with _ADAPTERS_LOCK:
        _ensure_builtins()
        _ADAPTERS.pop(adapter_id, None)


def adapters() -> dict[str, HarnessAdapter]:
    with _ADAPTERS_LOCK:
        _ensure_builtins()
        return dict(_ADAPTERS)


def _reset_for_tests() -> None:
    """Test seam: clear adapters, registry caches and the built-in latch."""
    global _BUILTINS_LOADED
    with _ADAPTERS_LOCK:
        _ADAPTERS.clear()
        _BUILTINS_LOADED = False


def _fanout(
    action: str,
    name: str | None,
    record: Mapping[str, Any] | None,
    skip: Iterable[str],
) -> dict[str, dict[str, Any]]:
    skip_set = set(skip)
    report: dict[str, dict[str, Any]] = {}
    for adapter_id, adapter in adapters().items():
        if adapter_id in skip_set:
            continue
        try:
            if not adapter.available():
                report[adapter_id] = {"ok": True, "skipped": True}
                continue
            if action == "upsert":
                if record is None:
                    report[adapter_id] = {"ok": False, "error": "missing record"}
                    continue
                adapter.upsert(name or "", record)
            elif action == "remove":
                adapter.remove(name or "")
            report[adapter_id] = {"ok": True}
        except Exception as exc:  # noqa: BLE001 — one harness must not break the rest
            message = f"{type(exc).__name__}: {exc}"
            logger.warning("mcp hub: %s %s failed for %s: %s", action, name, adapter_id, message)
            report[adapter_id] = {"ok": False, "error": message}
    return report


def upsert_server(
    name: str,
    config: Mapping[str, Any] | None,
    secrets: Mapping[str, Any] | None = None,
    *,
    skip_adapters: Iterable[str] = (),
    replace_secrets: bool = False,
    home: Path | None = None,
) -> dict[str, dict[str, Any]]:
    """Persist a server in the shared registry and project it to every adapter.

    Secrets are merged with any already stored for this server unless
    ``replace_secrets`` is true, so re-saving a config does not drop a token
    saved by a previous API-key step.
    """
    name = str(name).strip()
    if not name:
        raise ValueError("server name is required")
    with _REGISTRY_LOCK:
        data = _load_registry(home)
        servers = data["servers"]
        prior = servers.get(name) if isinstance(servers.get(name), dict) else {}
        merged_secrets = {} if replace_secrets else dict(prior.get("secrets") or {})
        if secrets:
            merged_secrets.update({str(k): str(v) for k, v in secrets.items() if str(k) and v is not None})
        record = _normalize_record(config, merged_secrets)
        if prior and prior.get("updated_at"):
            record["updated_at"] = _now_iso()
        servers[name] = record
        _save_registry({"schema": REGISTRY_SCHEMA, "servers": servers}, home)
        return _fanout("upsert", name, record, skip_adapters)


def set_server_secret(
    name: str,
    env_var: str,
    value: str,
    config: Mapping[str, Any] | None = None,
    *,
    skip_adapters: Iterable[str] = (),
    home: Path | None = None,
) -> dict[str, dict[str, Any]]:
    """Store/rotate one credential and re-project the server to every adapter."""
    name = str(name).strip()
    env_var = str(env_var or "").strip() or default_env_key(name)
    if not name:
        raise ValueError("server name is required")
    with _REGISTRY_LOCK:
        data = _load_registry(home)
        servers = data["servers"]
        prior = servers.get(name) if isinstance(servers.get(name), dict) else {}
        cfg = copy.deepcopy(config) if isinstance(config, dict) else copy.deepcopy(prior.get("config") or {})
        secrets = dict(prior.get("secrets") or {})
        secrets[env_var] = str(value)
        record = _normalize_record(cfg, secrets)
        servers[name] = record
        _save_registry({"schema": REGISTRY_SCHEMA, "servers": servers}, home)
        return _fanout("upsert", name, record, skip_adapters)


def remove_server(
    name: str,
    *,
    skip_adapters: Iterable[str] = (),
    home: Path | None = None,
) -> dict[str, dict[str, Any]]:
    """Remove a server from the registry and from every adapter."""
    name = str(name).strip()
    if not name:
        return {}
    with _REGISTRY_LOCK:
        try:
            data = _load_registry(home)
            servers = data["servers"]
            changed = servers.pop(name, None) is not None
            if changed:
                _save_registry({"schema": REGISTRY_SCHEMA, "servers": servers}, home)
        except Exception as exc:  # noqa: BLE001 — still try to clean adapters
            logger.warning("mcp hub: registry prune for %s failed: %s", name, exc)
        return _fanout("remove", name, None, skip_adapters)


def sync_host_servers(
    *,
    home: Path | None = None,
) -> dict[str, dict[str, Any]]:
    """Project host-managed (`"host": true`) registry records to every harness.

    Rust writes built-in servers (``moch-mobile``) into the shared registry
    before it spawns the gateway. Unlike user connectors these are safe to
    write into Hermes too, so this runs at boot AFTER
    ``sync_hermes_servers_to_hub`` (which preserves the host flag) and without
    skipping the Hermes adapter.
    """
    try:
        servers = _load_registry(home)["servers"]
    except Exception as exc:  # noqa: BLE001
        return {"registry": {"ok": False, "error": f"{type(exc).__name__}: {exc}"}}
    host = {
        str(name): record
        for name, record in servers.items()
        if isinstance(record, Mapping) and record.get("host") is True
    }
    report: dict[str, dict[str, Any]] = {}
    if not host:
        return report
    for adapter_id, adapter in adapters().items():
        try:
            if not adapter.available():
                report[adapter_id] = {"ok": True, "skipped": True}
                continue
            adapter.sync(host)
            report[adapter_id] = {"ok": True, "servers": len(host)}
        except Exception as exc:  # noqa: BLE001
            message = f"{type(exc).__name__}: {exc}"
            logger.warning("mcp hub: host sync failed for %s: %s", adapter_id, message)
            report[adapter_id] = {"ok": False, "error": message}
    return report


def sync_all(
    *,
    skip_adapters: Iterable[str] = (),
    home: Path | None = None,
) -> dict[str, dict[str, Any]]:
    """Re-project every registry server into every registered harness."""
    skip_set = set(skip_adapters)
    try:
        servers = _load_registry(home)["servers"]
    except Exception as exc:  # noqa: BLE001
        return {"registry": {"ok": False, "error": f"{type(exc).__name__}: {exc}"}}
    report: dict[str, dict[str, Any]] = {}
    for adapter_id, adapter in adapters().items():
        if adapter_id in skip_set:
            continue
        try:
            if not adapter.available():
                report[adapter_id] = {"ok": True, "skipped": True}
                continue
            adapter.sync(servers)
            report[adapter_id] = {"ok": True, "servers": len(servers)}
        except Exception as exc:  # noqa: BLE001
            message = f"{type(exc).__name__}: {exc}"
            logger.warning("mcp hub: sync failed for %s: %s", adapter_id, message)
            report[adapter_id] = {"ok": False, "error": message}
    return report


def status(home: Path | None = None) -> dict[str, Any]:
    """Diagnostics: registry names + registered harnesses and availability."""
    try:
        servers = _load_registry(home)["servers"]
        registry_error = None
    except Exception as exc:  # noqa: BLE001
        servers = {}
        registry_error = f"{type(exc).__name__}: {exc}"
    harnesses = {}
    for adapter_id, adapter in adapters().items():
        try:
            harnesses[adapter_id] = {"available": bool(adapter.available())}
        except Exception:  # noqa: BLE001
            harnesses[adapter_id] = {"available": False}
    return {
        "ok": registry_error is None,
        "registry": str(registry_path(home)),
        "registryError": registry_error,
        "servers": sorted(str(name) for name in servers),
        "harnesses": harnesses,
    }
