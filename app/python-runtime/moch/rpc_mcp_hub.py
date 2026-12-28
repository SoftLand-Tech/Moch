"""Fan custom MCP changes out to every thinker (Moch's gateway glue).

Wraps the three Hermes RPCs the Connectors screen uses to change servers:

- ``mcp.servers.add``         → record config + optional bearer token, project
- ``mcp.servers.set_api_key`` → rotate the stored secret, project
- ``mcp.servers.remove``      → remove from the shared registry + every harness

The original Hermes handler always runs first (validation, security check,
config.yaml and .env writes). Only a successful Hermes change is mirrored into
``moch.mcp_hub``; the Hermes adapter is skipped on that pass because the
original already wrote Hermes. Any hub/other-harness failure is logged and
never changes the RPC response.

Also registers two diagnostic RPCs for the hub itself:

- ``moch.mcpHub.status`` → registry servers + registered harnesses
- ``moch.mcpHub.sync``   → re-project all registry servers into every harness
"""

from __future__ import annotations

import copy
import logging
import re
from typing import Any, Callable

from . import mcp_hub

logger = logging.getLogger("moch.mcp_hub.rpc")

_REGISTERED = False
_SECRET_REF_RE = re.compile(r"\$\{([^}]+)\}")


def _ok(rid: Any, payload: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": rid, "result": payload}


def _err(rid: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}


def _strip_bearer(value: Any) -> str:
    text = str(value or "").strip()
    if text[:7].lower() == "bearer ":
        return text[7:].strip()
    return text


def _hermes_mcp_config():
    from hermes_cli import mcp_config

    return mcp_config


def _hermes_config():
    from hermes_cli import config

    return config


def _hermes_servers() -> dict[str, Any]:
    try:
        servers = _hermes_mcp_config()._get_mcp_servers()
        return servers if isinstance(servers, dict) else {}
    except Exception:  # noqa: BLE001 — fall back to the RPC response payload
        return {}


def _summary_to_config(summary: Any, params: dict[str, Any]) -> dict[str, Any]:
    """Best-effort config when the Hermes config read is unavailable (tests/older gateway)."""
    cfg: dict[str, Any] = {}
    raw = (params or {}).get("config")
    if isinstance(raw, dict):
        cfg = copy.deepcopy(raw)
    if not isinstance(summary, dict):
        return cfg
    if summary.get("url") and "url" not in cfg:
        cfg["url"] = summary["url"]
    if summary.get("command") and "command" not in cfg:
        cfg["command"] = summary["command"]
    if summary.get("args") and "args" not in cfg:
        cfg["args"] = list(summary["args"])
    if summary.get("auth") and "auth" not in cfg:
        cfg["auth"] = summary["auth"]
    if summary.get("tools") is not None and "tools" not in cfg:
        cfg["tools"] = copy.deepcopy(summary["tools"])
    if "enabled" in summary:
        cfg["enabled"] = bool(summary["enabled"])
    env_keys = summary.get("env")
    if isinstance(env_keys, list) and env_keys and "env" not in cfg:
        cfg["env"] = {str(key): f"${{{key}}}" for key in env_keys if key}
    return cfg


def _collect_secret_refs(config: Any) -> dict[str, str]:
    """Read secret values referenced by ``${VAR}`` in config headers/env.

    For the bearer-token path the original RPC already saved the value to
    ``.env``; this also captures catalog-installed keys and pre-existing
    values so a fresh OpenCode config can materialize them.
    """
    refs: set[str] = set()
    cfg = config if isinstance(config, dict) else {}
    for block in ("headers", "env"):
        values = cfg.get(block)
        if isinstance(values, dict):
            for value in values.values():
                if isinstance(value, str):
                    refs.update(_SECRET_REF_RE.findall(value))
    if not refs:
        return {}
    try:
        hc = _hermes_config()
    except Exception:  # noqa: BLE001
        return {}
    out: dict[str, str] = {}
    for key in sorted(refs):
        try:
            value = hc.get_env_value(key)
        except Exception:  # noqa: BLE001
            value = None
        if value:
            out[key] = str(value)
    return out


def _config_for(name: str, params: dict[str, Any], response: dict[str, Any]) -> dict[str, Any]:
    cfg = _hermes_servers().get(name)
    if isinstance(cfg, dict):
        return copy.deepcopy(cfg)
    result = response.get("result") if isinstance(response, dict) else {}
    return _summary_to_config((result or {}).get("server"), params)


def _sync_report_ok(report: Any, name: str) -> None:
    if not isinstance(report, dict):
        return
    for harness, result in report.items():
        if isinstance(result, dict) and result.get("ok") is False:
            logger.warning(
                "mcp hub: %s was not projected to %s: %s",
                name,
                harness,
                result.get("error") or "unknown error",
            )


def record_hermes_server(name: str) -> None:
    """Register an already-saved Hermes server (e.g. a catalog install)."""
    name = str(name or "").strip()
    if not name:
        return
    cfg = _hermes_servers().get(name)
    if not isinstance(cfg, dict):
        return
    secrets = _collect_secret_refs(cfg)
    if cfg.get("auth") == "oauth":
        token = mcp_hub.read_oauth_access_token(name)
        if token:
            secrets[mcp_hub.default_oauth_token_key(name)] = token
    report = mcp_hub.upsert_server(
        name,
        cfg,
        secrets,
        skip_adapters={"hermes"},
        replace_secrets=True,
    )
    _sync_report_ok(report, name)


def sync_hermes_servers_to_hub() -> None:
    """Import Hermes-configured servers not yet in the shared registry.

    Existing installs (or servers configured before the hub existed) otherwise
    stay Hermes-only forever. ``moch-browser`` is host-managed and skipped.
    """
    for name, cfg in _hermes_servers().items():
        if not isinstance(cfg, dict):
            continue
        if str(name) in mcp_hub.HOST_MCP_NAMES:
            continue
        try:
            record_hermes_server(str(name))
        except Exception:  # noqa: BLE001 — one bad entry must not break the rest
            logger.warning("mcp hub: importing Hermes server %s failed", name, exc_info=True)


def _after_oauth_start(params: dict[str, Any], response: dict[str, Any]) -> None:
    name = str((params or {}).get("name") or "").strip()
    if name:
        record_hermes_server(name)


def _after_oauth_poll(params: dict[str, Any], response: dict[str, Any]) -> None:
    result = response.get("result") if isinstance(response, dict) else None
    if not isinstance(result, dict) or result.get("status") != "approved":
        return
    name = str((params or {}).get("name") or "").strip()
    if name:
        record_hermes_server(name)


def _after_test(params: dict[str, Any], response: dict[str, Any]) -> None:
    result = response.get("result") if isinstance(response, dict) else None
    if not isinstance(result, dict) or result.get("ok") is not True:
        return
    name = str((params or {}).get("name") or "").strip()
    if name:
        record_hermes_server(name)


def _after_add(params: dict[str, Any], response: dict[str, Any]) -> None:
    result = response.get("result") if isinstance(response, dict) else None
    result = result if isinstance(result, dict) else {}
    name = str(result.get("name") or (params or {}).get("name") or "").strip()
    if not name:
        return
    cfg = _config_for(name, params or {}, response)
    secrets = _collect_secret_refs(cfg)
    token = (params or {}).get("bearer_token")
    if token:
        normalized = _strip_bearer(token)
        if normalized and normalized.lower() != "bearer":
            env_key = mcp_hub.default_env_key(name)
            secrets[env_key] = normalized
            if not isinstance(cfg.get("headers"), dict):
                cfg["headers"] = {"Authorization": f"Bearer ${{{env_key}}}"}
    report = mcp_hub.upsert_server(name, cfg, secrets, skip_adapters={"hermes"})
    _sync_report_ok(report, name)


def _after_set_api_key(params: dict[str, Any], response: dict[str, Any]) -> None:
    result = response.get("result") if isinstance(response, dict) else None
    result = result if isinstance(result, dict) else {}
    name = str(result.get("name") or (params or {}).get("name") or "").strip()
    if not name:
        return
    env_var = str(result.get("env_var") or mcp_hub.default_env_key(name)).strip() or mcp_hub.default_env_key(name)
    cfg = _config_for(name, params or {}, response)
    raw_value = str((params or {}).get("value") or "")
    # Hermes strips a pasted "Bearer " prefix for HTTP header auth; stdio env
    # values are stored verbatim.
    value = _strip_bearer(raw_value) if cfg.get("url") else raw_value
    report = mcp_hub.set_server_secret(
        name,
        env_var,
        value,
        cfg,
        skip_adapters={"hermes"},
    )
    _sync_report_ok(report, name)


def _after_remove(params: dict[str, Any], response: dict[str, Any]) -> None:
    name = str((params or {}).get("name") or "").strip()
    if not name:
        return
    report = mcp_hub.remove_server(name, skip_adapters={"hermes"})
    _sync_report_ok(report, name)


def _wrap(original: Callable, after: Callable, label: str) -> Callable:
    def handler(rid: Any, params: dict[str, Any]) -> Any:
        response = original(rid, params)
        try:
            if isinstance(response, dict) and "result" in response:
                after(params or {}, response)
        except Exception:  # noqa: BLE001 — hub failures never break the RPC
            logger.warning("mcp hub: post-%s sync failed", label, exc_info=True)
        return response

    handler.__name__ = getattr(original, "__name__", label)
    return handler


def install(tg_server: Any) -> bool:
    """Wrap the MCP mutation RPCs once and register hub diagnostics."""
    global _REGISTERED
    if _REGISTERED:
        return True
    methods = getattr(tg_server, "_methods", None)
    if methods is None:
        return False
    add = methods.get("mcp.servers.add")
    set_key = methods.get("mcp.servers.set_api_key")
    remove = methods.get("mcp.servers.remove")
    if add is None or set_key is None or remove is None:
        return False

    methods["mcp.servers.add"] = _wrap(add, _after_add, "add")
    methods["mcp.servers.set_api_key"] = _wrap(set_key, _after_set_api_key, "set_api_key")
    methods["mcp.servers.remove"] = _wrap(remove, _after_remove, "remove")
    for method, after, label in (
        ("mcp.servers.oauth.start", _after_oauth_start, "oauth.start"),
        ("mcp.servers.oauth.poll", _after_oauth_poll, "oauth.poll"),
        ("mcp.servers.test", _after_test, "test"),
    ):
        original = methods.get(method)
        if original is not None:
            methods[method] = _wrap(original, after, label)

    def _hub_sync(rid: Any, params: dict[str, Any]) -> dict[str, Any]:
        sync_hermes_servers_to_hub()
        return _ok(rid, {"ok": True, "adapters": mcp_hub.sync_all(skip_adapters={"hermes"})})

    def _hub_status(rid: Any, params: dict[str, Any]) -> dict[str, Any]:
        return _ok(rid, mcp_hub.status())

    methods.setdefault("moch.mcpHub.status", _hub_status)
    methods.setdefault("moch.mcpHub.sync", _hub_sync)
    _REGISTERED = True
    return True


def patch_catalog_install() -> bool:
    """Make dashboard/connectors catalog installs enter the shared registry too.

    The mobile Browse tab installs through REST ``/api/mcp/catalog/install``,
    which calls ``hermes_cli.mcp_catalog.install_entry``. Patching that module
    seam (not vendored source) mirrors any synchronous install to the hub.
    """
    try:
        from hermes_cli import mcp_catalog
    except Exception:  # noqa: BLE001
        return False
    if getattr(mcp_catalog.install_entry, "_moch_hub_wrapped", False):
        return True
    original = mcp_catalog.install_entry

    def wrapped(entry: Any, *args: Any, **kwargs: Any) -> Any:
        result = original(entry, *args, **kwargs)
        try:
            name = getattr(entry, "name", None)
            if name:
                record_hermes_server(str(name))
        except Exception:  # noqa: BLE001
            logger.warning("mcp hub: catalog post-install sync failed", exc_info=True)
        return result

    wrapped._moch_hub_wrapped = True
    mcp_catalog.install_entry = wrapped
    return True
