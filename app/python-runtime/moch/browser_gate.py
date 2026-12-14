"""Hermes gets the browser from Moch's MCP server, not from its own browser tools.

The host runtime starts ``moch-browser`` (Rust, ``browser_mcp.rs``) before
this process is spawned and hands its URL over: in the environment at spawn
(``MOCH_BROWSER_MCP_URL``) and on every live ``/moch/browser-gate``
notification (``moch_url``), so either boot order works. That server is the
ONE browser implementation every thinker shares — OpenCode is pointed at the
same URL — so nothing browser-specific needs to live inside Hermes.

This module makes the running gateway use it:

1. write ``mcp_servers.moch-browser`` into config.yaml,
2. take Hermes' own ``browser_*`` tools out of the registry (and disable the
   built-in ``browser`` toolset in config), so the model is never offered two
   overlapping browser families,
3. connect the server and refresh live sessions.

Why deregister instead of only disabling the toolset: a session rebuilt with
its prompt cache preserved keeps any tool that is still registered
(``tools.mcp_tool_agent._merge_preserving_prefix``), so existing chats would
have kept the Python ``browser_*`` tools, which on-device have no backend and
fail. A deregistered tool is dropped everywhere.

Why there is no warm-up loop any more (the old ``_prewarm_browser`` /
``_MOCH_WARMING_NOTE`` machinery): the server is up before Hermes boots, so
the browser is configured before the first session is built. When the relay
behind it is not running, the MCP tools answer with the one instruction that
fixes it ("open the Browser screen once") instead of being absent.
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

MCP_SERVER_NAME = "moch-browser"
ENV_URL = "MOCH_BROWSER_MCP_URL"
DISABLED_TOOLSET = "browser"
NATIVE_TOOL_PREFIX = "browser_"
TOOL_SEARCH_KEY = "tools.tool_search.enabled"

# `http://127.0.0.1:<port>/<token>`: the server's URL carries its per-install
# token as the first path segment (hex), the same convention as the relay.
_URL_RE = re.compile(r"^http://127\.0\.0\.1:(\d{1,5})/([0-9A-Za-z_-]{16,})$")

_STATE: dict[str, Any] = {"url": None, "applied_at": None, "native_tools_removed": 0}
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
    """Persist one config.yaml key through the gateway's own writer (the
    `/yolo` and `approvals.mode` path). Never raises.

    The writer round-trips through hermes' config loader, so a first write can
    bring up the user config file. It refuses a dotted path whose parent is not
    a mapping (``tools`` holding a platform-toolset list, say): that key is
    left alone and reported. Everything else is written.
    """
    try:
        from tui_gateway import server as gateway

        writer = getattr(gateway, "_write_config_key", None)
        if not callable(writer):
            logger.warning("browser gate: gateway config writer is missing; %s not persisted", key_path)
            return False
    except Exception:  # noqa: BLE001
        logger.debug("browser gate: the gateway is not importable yet", exc_info=True)
        return False
    try:
        writer(key_path, value)
        return True
    except Exception as exc:  # noqa: BLE001 — config trouble must not break the gate
        logger.warning(
            "browser gate: %s could not be written (%s: %s) — leaving it alone",
            key_path,
            type(exc).__name__,
            exc,
        )
        return False


def disabled_toolsets(config: dict[str, Any]) -> list[str]:
    """``agent.disabled_toolsets`` as a list; accepts the list and the
    comma-separated string forms hermes reads."""
    raw = (config.get("agent") or {}).get("disabled_toolsets") if isinstance(config, dict) else None
    if isinstance(raw, str):
        items: list[Any] = re.split(r"[,\s]+", raw)
    elif isinstance(raw, (list, tuple)):
        items = list(raw)
    else:
        return []
    return [str(item).strip() for item in items if str(item).strip()]


def tool_search_is_explicit(config: dict[str, Any]) -> bool | None:
    """Whether the user pinned Hermes' Tool Search setting.

    True / False = ``tools.tool_search.enabled`` is set to on/off; None = not
    configured (Hermes' default applies). Returns ``False`` when the ``tools``
    section has a shape this gate must not touch (a list of platform toolsets).
    """
    tools = config.get("tools") if isinstance(config, dict) else None
    if tools is None:
        return None
    if not isinstance(tools, dict):
        return False
    tool_search = tools.get("tool_search")
    if tool_search is None:
        return None  # a tools section without the setting is not a choice
    if isinstance(tool_search, dict):
        return "enabled" in tool_search
    # A bare bool is the legacy form of the same setting.
    return isinstance(tool_search, bool)


def planned_writes(config: dict[str, Any], url: str) -> list[tuple[str, Any]]:
    """The config.yaml writes ``apply`` needs, given what is on disk now.

    Every key that already has the wanted value is left alone, so a boot or a
    repeated gate notification does not rewrite config.yaml for nothing.

    - the server entry, enabled, at ``url``;
    - ``browser`` in ``agent.disabled_toolsets`` (anything else kept);
    - Tool Search off, unless the user set it: Hermes hides EVERY MCP tool
      behind its tool_search/tool_describe/tool_call bridge whenever the
      feature is on, and it is on by default. Hermes' own ``browser_*`` tools
      were "core" and never hidden; the browser must not become a tool the
      model has to look up before it can open a page.
    """
    writes: list[tuple[str, Any]] = []
    servers = config.get("mcp_servers")
    servers = servers if isinstance(servers, dict) else {}
    wanted = {"url": url, "enabled": True}
    if servers.get(MCP_SERVER_NAME) != wanted:
        writes.append((f"mcp_servers.{MCP_SERVER_NAME}", wanted))
    disabled = disabled_toolsets(config)
    if DISABLED_TOOLSET not in disabled:
        writes.append(("agent.disabled_toolsets", [*disabled, DISABLED_TOOLSET]))
    explicit = tool_search_is_explicit(config)
    if explicit is None:
        writes.append((TOOL_SEARCH_KEY, "off"))
    return writes


def _load_config() -> dict[str, Any]:
    """config.yaml AS WRITTEN — never the merged/defaults view.

    ``hermes_cli.config.load_config()`` merges the shipped defaults, so the
    default ``tools.tool_search.enabled: auto`` would look like a user choice
    and the gate would never switch Tool Search off (and a key that already
    has its wanted value would look unwritten). The gateway's raw primitive is
    the same one its own write-back uses.
    """
    try:
        from tui_gateway import server as gateway

        raw = getattr(gateway, "_load_cfg_raw", None)
        if callable(raw):
            cfg = raw()
            return cfg if isinstance(cfg, dict) else {}
    except Exception:  # noqa: BLE001 — no gateway yet (tests, boot): fall through
        logger.debug("browser gate: raw config unavailable", exc_info=True)
    try:
        from hermes_cli.config import load_config

        cfg = load_config()
        return cfg if isinstance(cfg, dict) else {}
    except Exception:  # noqa: BLE001
        logger.debug("browser gate: reading config failed", exc_info=True)
        return {}


# ── Registry ───────────────────────────────────────────────────────────────


def native_browser_tool_names() -> list[str]:
    """Every registered ``browser_*`` tool (Hermes' own). MCP tools are named
    ``mcp__<server>__<tool>`` and never match."""
    try:
        from tools.registry import registry

        return sorted(e.name for e in registry.get_all_entries() if e.name.startswith(NATIVE_TOOL_PREFIX))
    except Exception:  # noqa: BLE001
        logger.debug("browser gate: listing the registry failed", exc_info=True)
        return []


def _remove_native_browser_tools() -> int:
    from tools.registry import registry

    removed = 0
    for name in native_browser_tool_names():
        try:
            registry.deregister(name)
            removed += 1
        except Exception:  # noqa: BLE001 — one stubborn tool must not stop the rest
            logger.debug("browser gate: deregistering %s failed", name, exc_info=True)
    if removed:
        logger.info("browser gate: removed %d Hermes browser_* tool(s); the browser is the %s MCP server", removed, MCP_SERVER_NAME)
    return removed


# ── Sessions ───────────────────────────────────────────────────────────────


def refresh_live_sessions() -> int:
    """Rebuild every live session's tool list from the registry.

    A plain rebuild, not a prefix-preserving one: the Python ``browser_*``
    tools have to LEAVE these lists, which the cache-preserving merge would
    not do. It costs each live session one prompt-cache refill on its next
    message — and only on the rare path where a session existed before the
    gate applied (a cold start configures the browser before any session is
    built).
    """
    from tui_gateway.server import _emit, _load_enabled_toolsets, _session_info, _sessions, _sessions_lock
    from tools.mcp_tool_agent import refresh_agent_mcp_tools

    with _sessions_lock:
        live = [(sid, sess) for sid, sess in list(_sessions.items()) if sess.get("agent") is not None]
    for sid, sess in live:
        agent = sess["agent"]
        try:
            # enabled_override re-resolves toolsets, so a server enabled in
            # config (and the disabled browser toolset) is picked up.
            refresh_agent_mcp_tools(agent, enabled_override=_load_enabled_toolsets(), quiet_mode=True)
        except Exception:  # noqa: BLE001
            logger.warning("browser gate: refreshing session %s failed", sid, exc_info=True)
        with contextlib.suppress(Exception):
            _emit("session.info", sid, _session_info(agent, sess))
    return len(live)


def broadcast_catalog_change() -> int:
    """Make a tool-set change visible to every catalog consumer, live sessions included.

    Not part of the MCP gate's own flow (``apply`` connects and refreshes): this
    is the rebroadcast the old env-gate module exposed, kept for the desktop
    workspace, which flips ``BROWSER_CDP_URL`` to its own Chromium and needs
    live sessions to see the change. Returns the number of live sessions
    refreshed. Never raises.
    """
    try:
        from tools.mcp_tool_agent import reprobe_tool_availability

        reprobe_tool_availability()
    except Exception:  # noqa: BLE001 — cache shapes drift; the refresh below still runs
        logger.debug("browser gate: catalog cache clear failed", exc_info=True)
    try:
        return refresh_live_sessions()
    except Exception:  # noqa: BLE001 — no gateway yet
        logger.debug("browser gate: no live sessions to refresh", exc_info=True)
        return 0


def connect_and_refresh() -> dict[str, Any]:
    """Connect the server (idempotent — only servers not yet connected are
    retried, others stay up), drop the catalog caches, refresh live sessions."""
    out: dict[str, Any] = {"mcp_tools": [], "sessions_refreshed": 0, "errors": []}
    try:
        from tools.mcp_tool_agent import reprobe_tool_availability
        from tools.mcp_tool_discovery import discover_mcp_tools

        reprobe_tool_availability()
        out["mcp_tools"] = list(discover_mcp_tools() or [])
    except Exception as exc:  # noqa: BLE001
        logger.warning("browser gate: connecting %s failed: %s", MCP_SERVER_NAME, exc)
        out["errors"].append(str(exc))
    try:
        out["sessions_refreshed"] = refresh_live_sessions()
    except Exception as exc:  # noqa: BLE001
        # No gateway yet (boot path): nothing live to refresh.
        logger.debug("browser gate: no live sessions to refresh (%s)", exc)
    return out


# ── Gate ───────────────────────────────────────────────────────────────────


def apply(mcp_url: Any) -> dict[str, Any]:
    """Make the running process use the ``moch-browser`` MCP server. Idempotent:
    a second call with the same URL does nothing (the Kotlin relay arm loop
    re-notifies every second until the gateway is up)."""
    url = normalize_url(mcp_url)
    if url is None:
        return {**status(), "ok": False, "error": "not a moch-browser MCP URL (expected http://127.0.0.1:<port>/<token>)"}
    with _LOCK:
        already_applied = _STATE.get("url") == url
        if not already_applied:
            # Importing model_tools runs tool discovery, so Hermes' own browser
            # tools are registered before we take them out.
            try:
                import model_tools  # noqa: F401
            except Exception:  # noqa: BLE001 — removal below simply finds nothing yet
                logger.debug("browser gate: model_tools not importable yet", exc_info=True)
            writes = planned_writes(_load_config(), url)
            persisted = True
            for key_path, value in writes:
                persisted = _write_key(key_path, value) and persisted
            if any(key.startswith("mcp_servers.") for key, _ in writes):
                logger.info("browser gate: configured %s (%d config key(s))", MCP_SERVER_NAME, len(writes))
            # The disabled-toolset entry is belt and braces for anything that
            # re-registers the native tools later: the toolset then stays
            # hidden in every new catalog build.
            removed = _remove_native_browser_tools()
            _STATE.update(url=url, applied_at=time.time(), native_tools_removed=removed, persisted=persisted)
            logger.info("browser gate: Hermes now gets the browser from the %s MCP server", MCP_SERVER_NAME)
    # Answered outside the work above: this is the path the relay arm loop hits
    # once per second, so it must stay free of registry or session work.
    if already_applied:
        return {**status(), "ok": True, "changed": False}
    out = connect_and_refresh()
    return {**status(), "ok": True, "changed": True, **out}


def remove() -> dict[str, Any]:
    """Stop offering the browser after the host reports the relay stopped.

    The server entry is kept but disabled (its URL survives for the next
    ``apply``). Hermes' own browser tools are NOT brought back: on this phone
    the MCP server is the browser, and with the relay down they could not
    work either.
    """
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
        logger.warning("browser gate: disconnecting %s failed: %s", MCP_SERVER_NAME, exc)
        out["errors"].append(str(exc))
    try:
        out["sessions_refreshed"] = refresh_live_sessions()
    except Exception as exc:  # noqa: BLE001
        logger.debug("browser gate: no live sessions to refresh (%s)", exc)
    return {**status(), "ok": True, "changed": True, **out}


def arm_from_env() -> dict[str, Any] | None:
    """``apply`` the URL the host passed at spawn; ``None`` when there is none
    (the server could not start: Hermes then simply has no browser)."""
    url = env_url()
    if url is None:
        return None
    return apply(url)
