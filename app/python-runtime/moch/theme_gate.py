"""Hermes gets Moch's `moch-theme` MCP tools from the host-side server.

The Rust host runtime starts ``moch-theme`` (``theme_mcp.rs``) before Hermes
is spawned and hands its URL over in ``MOCH_THEME_MCP_URL``. This module makes
the running gateway use it, modeled on ``browser_gate`` but WITHOUT touching
Hermes' native tools or toolset settings:

1. write ``mcp_servers.moch-theme = {url, enabled: true}`` into config.yaml
   through the gateway's own config writer (preserving everything else),
2. connect the MCP server, drop the tool-availability cache and refresh live
   sessions so every chat — new or restored — sees the same theme tools.

Like the browser gate it is idempotent (safe to call at boot and repeatedly),
and every failure is logged without breaking gateway boot. No native tools are
removed: the theme tools are additive.
"""

from __future__ import annotations

import contextlib
import logging
import os
import re
import threading
import time
from typing import Any

logger = logging.getLogger(__name__)

MCP_SERVER_NAME = "moch-theme"
ENV_URL = "MOCH_THEME_MCP_URL"

# `http://127.0.0.1:<port>/<token>`: the server's URL carries its per-install
# token as the first path segment (hex), the same convention as browser/relay.
_URL_RE = re.compile(r"^http://127\.0\.0\.1:(\d{1,5})/([0-9A-Za-z_-]{16,})$")

_STATE: dict[str, Any] = {"url": None, "applied_at": None}
# Reentrant: a gate call may read its own status while deciding.
_LOCK = threading.RLock()


def normalize_url(raw: Any) -> str | None:
    """The MCP URL as the host sends it, or ``None`` when it is not one.

    Loopback only, and the token must be there: anything else would point
    Hermes at a server this host did not start.
    """
    if not isinstance(raw, str):
        return None
    match = _URL_RE.match(raw.strip())
    if match is None or not 0 < int(match.group(1)) < 65536:
        return None
    return raw.strip()


def env_url() -> str | None:
    """The URL the host put in this process's environment, if any."""
    return normalize_url(os.environ.get(ENV_URL))


def status() -> dict[str, Any]:
    with _LOCK:
        return dict(_STATE)


def is_active() -> bool:
    with _LOCK:
        return _STATE.get("url") is not None


# ── Config ─────────────────────────────────────────────────────────────────


def _write_key(key_path: str, value: Any) -> bool:
    """Persist one config.yaml key through the gateway's own writer. Never raises."""
    try:
        from tui_gateway import server as gateway

        writer = getattr(gateway, "_write_config_key", None)
        if not callable(writer):
            logger.warning("theme gate: gateway config writer is missing; %s not persisted", key_path)
            return False
    except Exception:  # noqa: BLE001
        logger.debug("theme gate: the gateway is not importable yet", exc_info=True)
        return False
    try:
        writer(key_path, value)
        return True
    except Exception as exc:  # noqa: BLE001 — config trouble must not break the gate
        logger.warning(
            "theme gate: %s could not be written (%s: %s) — leaving it alone",
            key_path,
            type(exc).__name__,
            exc,
        )
        return False


def planned_writes(config: dict[str, Any], url: str) -> list[tuple[str, Any]]:
    """The config.yaml writes ``apply`` needs, given what is on disk now.

    Only the server entry; every key that already has the wanted value is left
    alone so a boot or repeated call does not rewrite config.yaml.
    """
    writes: list[tuple[str, Any]] = []
    servers = config.get("mcp_servers") if isinstance(config, dict) else None
    servers = servers if isinstance(servers, dict) else {}
    wanted = {"url": url, "enabled": True}
    if servers.get(MCP_SERVER_NAME) != wanted:
        writes.append((f"mcp_servers.{MCP_SERVER_NAME}", wanted))
    return writes


def _load_config() -> dict[str, Any]:
    """config.yaml AS WRITTEN — never the merged/defaults view."""
    try:
        from tui_gateway import server as gateway

        raw = getattr(gateway, "_load_cfg_raw", None)
        if callable(raw):
            cfg = raw()
            return cfg if isinstance(cfg, dict) else {}
    except Exception:  # noqa: BLE001 — no gateway yet (tests, boot): fall through
        logger.debug("theme gate: raw config unavailable", exc_info=True)
    try:
        from hermes_cli.config import load_config

        cfg = load_config()
        return cfg if isinstance(cfg, dict) else {}
    except Exception:  # noqa: BLE001
        logger.debug("theme gate: reading config failed", exc_info=True)
        return {}


# ── Sessions ───────────────────────────────────────────────────────────────


def refresh_live_sessions() -> int:
    """Rebuild every live session's tool list from the registry."""
    from tui_gateway.server import _emit, _load_enabled_toolsets, _session_info, _sessions, _sessions_lock
    from tools.mcp_tool_agent import refresh_agent_mcp_tools

    with _sessions_lock:
        live = [(sid, sess) for sid, sess in list(_sessions.items()) if sess.get("agent") is not None]
    for sid, sess in live:
        agent = sess["agent"]
        try:
            refresh_agent_mcp_tools(agent, enabled_override=_load_enabled_toolsets(), quiet_mode=True)
        except Exception:  # noqa: BLE001
            logger.warning("theme gate: refreshing session %s failed", sid, exc_info=True)
        with contextlib.suppress(Exception):
            _emit("session.info", sid, _session_info(agent, sess))
    return len(live)


def connect_and_refresh() -> dict[str, Any]:
    """Connect the server and refresh live sessions/catalog caches."""
    out: dict[str, Any] = {"mcp_tools": [], "sessions_refreshed": 0, "errors": []}
    try:
        from tools.mcp_tool_agent import reprobe_tool_availability
        from tools.mcp_tool_discovery import discover_mcp_tools

        reprobe_tool_availability()
        out["mcp_tools"] = list(discover_mcp_tools() or [])
    except Exception as exc:  # noqa: BLE001
        logger.warning("theme gate: connecting %s failed: %s", MCP_SERVER_NAME, exc)
        out["errors"].append(str(exc))
    try:
        out["sessions_refreshed"] = refresh_live_sessions()
    except Exception as exc:  # noqa: BLE001
        # No gateway yet (boot path): nothing live to refresh.
        logger.debug("theme gate: no live sessions to refresh (%s)", exc)
    return out


# ── Gate ───────────────────────────────────────────────────────────────────


def apply(mcp_url: Any) -> dict[str, Any]:
    """Make the running process use the ``moch-theme`` MCP server. Idempotent."""
    url = normalize_url(mcp_url)
    if url is None:
        return {
            **status(),
            "ok": False,
            "error": "not a moch-theme MCP URL (expected http://127.0.0.1:<port>/<token>)",
        }
    with _LOCK:
        already_applied = _STATE.get("url") == url
        if not already_applied:
            writes = planned_writes(_load_config(), url)
            persisted = True
            for key_path, value in writes:
                persisted = _write_key(key_path, value) and persisted
            if writes:
                logger.info("theme gate: configured %s (%d config key(s))", MCP_SERVER_NAME, len(writes))
            _STATE.update(url=url, applied_at=time.time(), persisted=persisted)
            logger.info("theme gate: Hermes now has the %s MCP server", MCP_SERVER_NAME)
    if already_applied:
        return {**status(), "ok": True, "changed": False}
    out = connect_and_refresh()
    return {**status(), "ok": True, "changed": True, **out}


def remove() -> dict[str, Any]:
    """Disable the server entry after the host reports the theme server is gone."""
    with _LOCK:
        if _STATE.get("url") is None:
            return {**status(), "ok": True, "changed": False}
        _write_key(f"mcp_servers.{MCP_SERVER_NAME}", {"enabled": False})
        _STATE.update(url=None, applied_at=None)
    out: dict[str, Any] = {"mcp_tools": [], "sessions_refreshed": 0, "errors": []}
    try:
        from tools.mcp_tool_agent import reprobe_tool_availability
        from tools.mcp_tool_discovery import reconcile_mcp_servers_with_config

        reconcile_mcp_servers_with_config()
        reprobe_tool_availability()
    except Exception as exc:  # noqa: BLE001
        logger.warning("theme gate: disconnecting %s failed: %s", MCP_SERVER_NAME, exc)
        out["errors"].append(str(exc))
    try:
        out["sessions_refreshed"] = refresh_live_sessions()
    except Exception as exc:  # noqa: BLE001
        logger.debug("theme gate: no live sessions to refresh (%s)", exc)
    return {**status(), "ok": True, "changed": True, **out}


def arm_from_env() -> dict[str, Any] | None:
    """``apply`` the URL the host passed at spawn; ``None`` when there is none."""
    url = env_url()
    if url is None:
        return None
    return apply(url)
