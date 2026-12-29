"""Milestone 3: run hermes' serve gateway in-process, bound to loopback.

The phone app already speaks hermes' v7 JSON-RPC gateway protocol
(``/api/ws``) over a WebSocket — against the relay today. This module runs
the SAME server the relay fronts (``hermes_cli.web_server.start_server``,
headless serve mode) inside the app process on 127.0.0.1, so the RN client
connects with ``ws://127.0.0.1:<port>/api/ws?token=<token>`` and every
existing screen — chat, sessions, model/provider setup (``model.save_key``)
— works unchanged.

Auth: we mint the session token ourselves and export it as
``HERMES_DASHBOARD_SESSION_TOKEN`` BEFORE importing ``web_server`` (the
module resolves it at import time; this is exactly how the desktop shell
boots serve). Loopback bind keeps hermes' auth gate in loopback mode.

Lifecycle: ``start_server`` blocks (it drives uvicorn directly), so it runs
on a dedicated daemon thread; readiness = the TCP port accepting (uvicorn
binds only after its lifespan startup completed). stop/restart is deferred
to Milestone 6 (foreground-service lifecycle) — see MILESTONE-3.md.
"""

from __future__ import annotations

import json
import os
import secrets
import socket
import sys
import threading
import time
import traceback
from typing import Any

_STATE: dict[str, Any] = {
    "started": False,
    "starting": False,
    "port": None,
    "token": None,
    "error": None,
    # BH-000047: terminal marker — the supervised boot exhausted its retry
    # schedule. start()'s wait loop and info()'s self-heal key off it so a
    # transient per-attempt error (about to be retried) is not reported as
    # final, and a late successful attempt is never hidden behind a stale one.
    "boot_gave_up": False,
}
_LOCK = threading.Lock()
_READY_TIMEOUT_S = 90.0  # first boot extracts/compiles; phone storage is slow
_SERVER_LISTENING_EVENT = threading.Event()


def _boot_timing(stage: str) -> None:
    if os.environ.get("MOCH_BOOT_TIMING") == "1":
        try:
            t0 = float(os.environ.get("MOCH_BOOT_T0") or "")
        except ValueError:
            t0 = time.monotonic()
        dt_ms = (time.monotonic() - t0) * 1000.0
        print(f"[moch-boot-timing] py +{dt_ms:7.1f}ms {stage}", file=sys.stderr, flush=True)


def _ready_poll_delay(waited: float) -> float:
    """Adaptive readiness poll step: snappy right after spawn, gentler later."""
    if waited < 1.0:
        return 0.02
    if waited < 3.0:
        return 0.05
    if waited < 8.0:
        return 0.10
    return 0.25

# BH-000047 / GitHub #101 — the boot chain used to be single-shot: a failure
# anywhere in ``_run_server`` landed in ``_STATE['error']`` and the gateway
# stayed dead for the life of the process (the Kotlin side's bootAttempted
# AtomicBoolean never retries either, so cron knocks + the RN client just saw
# a dead gateway). Bounded supervised retries with growing backoff: one
# initial try plus one retry per scheduled delay. Pure data so tests can pin
# the schedule; give-up leaves the error state exactly as before.
_BOOT_RETRY_DELAYS_S: tuple[float, ...] = (5.0, 15.0, 60.0)


# ── Boot warm-up ───────────────────────────────────────────────────────────
# The first session's first catalog build should not pay the registry walk
# and schema build mid-request. One build at boot (below) warms the memo;
# the registry only fills in at import, which has happened by then.


def _warm_imports_and_catalog() -> None:
    """First-import cost at boot, not mid-request (Tier A bundle), plus ONE
    full tool-catalog build (BUG-132): the first session's first
    get_tool_definitions() then hits a warm memo instead of paying the
    registry walk + schema build mid-request. All best-effort — failures are
    swallowed."""
    for _mod in ("edge_tts", "PIL.Image", "aiohttp"):
        try:
            __import__(_mod)
        except Exception:
            pass
    try:
        import model_tools as _mt

        _mt.get_tool_definitions(None, None, quiet_mode=True)
    except Exception:
        pass


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _port_accepts(port: int, timeout_s: float = 0.25) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout_s):
            return True
    except OSError:
        return False


def _load_or_mint_token() -> str:
    """Stable per-install gateway token: `<hermes home>/.moch-gateway-token`.

    The RN client saves host+token once when pairing "This phone" and
    auto-reconnects on later launches — a per-boot token would break that
    (stable token + fixed port mirrors how the desktop shell pins its
    loopback backend). App-private storage, 0600.
    """
    from moch import hermes_boot

    token_file = hermes_boot._hermes_home() / ".moch-gateway-token"
    try:
        token = token_file.read_text(encoding="utf-8").strip()
        if token:
            return token
    except OSError:
        pass
    token = secrets.token_urlsafe(32)
    token_file.parent.mkdir(parents=True, exist_ok=True)
    token_file.write_text(token + "\n", encoding="utf-8")
    try:
        os.chmod(token_file, 0o600)
    except OSError:
        pass
    return token


# hermes' headless serve shim (web_server_dashboard.mount_spa under
# HERMES_SERVE_HEADLESS=1) registers its root handshake on this catch-all path.
_ROOT_SHIM_PATH = "/{full_path:path}"
# Marker attr set on the replacement endpoint so re-runs recognise their own work.
_ROOT_SHIM_MARKER = "_moch_root_shim_neutralized"


def _neutralize_root_token_handshake(application: Any) -> bool:
    """BUG-120 / GitHub #67 — stop the loopback root from serving the session token.

    Under ``HERMES_SERVE_HEADLESS=1`` (set below, before the web_server import)
    hermes' SPA mount answers unauthenticated ``GET /`` with an HTML page
    embedding ``window.__HERMES_SESSION_TOKEN__=<the live gateway token>`` — a
    desktop-Electron handshake (upstream #94227/#95575). No Moch consumer needs
    it: the RN client gets the token over the JNI bridge
    (``HermesBridge.getGateway``) and authenticates REST/WS via
    ``X-Hermes-Session-Token`` / ``?token=``, never via HTTP-GET /. But this
    gateway binds plain loopback TCP (127.0.0.1:9119), which every app on the
    phone can reach — so that page handed the full hermes API to any
    co-installed app (same threat model the browser relay is token-gated
    against, FEATURE-BROWSER.md §Safety).

    Fix = surgical route-table swap from the Moch side (hermes-src stays
    pristine — the boot-time-patch convention of ``_tg_server._SlashWorker``
    and the dispatch wrapper below): remove the shim's catch-all GET route and
    re-register the same path with an endpoint that ALWAYS returns the shim's
    own no-token 404 JSON, so ``/`` answers exactly what every other unmatched
    path answers. /api/* routes, public paths and the WS ``?token=`` handshake
    are untouched — we do NOT set ``app.state.auth_required`` (gated mode
    rejects the legacy ``?token=`` the RN client still uses).

    Idempotent: on an already-neutralized app it only strips stray duplicate
    shims and never registers a second replacement. Returns True when no
    token-serving catch-all remains, False when the upstream shape changed
    (warned, never raised — boot must not die here).
    """
    try:
        routes = application.router.routes
        matching = [
            r for r in routes
            if getattr(r, "path", None) == _ROOT_SHIM_PATH
            and "GET" in (getattr(r, "methods", None) or ())
        ]

        def _ours(route: Any) -> bool:
            return bool(getattr(getattr(route, "endpoint", None), _ROOT_SHIM_MARKER, False))

        if any(_ours(r) for r in matching):
            # Second run (or a double mount_spa): keep OUR replacement, drop
            # any duplicate upstream shims, register nothing new.
            routes[:] = [r for r in routes if r not in matching or _ours(r)]
            return True
        if not matching:
            print(
                f"[moch] WARNING BUG-120: headless root shim route {_ROOT_SHIM_PATH} not found "
                "— GET / NOT neutralized (upstream web_server_dashboard changed shape?)",
                flush=True,
            )
            return False
        routes[:] = [r for r in routes if r not in matching]

        from fastapi.responses import JSONResponse

        try:  # keep the 404 body identical to the shim's non-root reply
            from hermes_cli.web_server_dashboard import _HEADLESS_MSG
        except Exception:
            _HEADLESS_MSG = "Headless backend (hermes serve): web UI disabled."

        async def _moch_no_frontend(full_path: str):  # same signature as the shim
            return JSONResponse({"error": _HEADLESS_MSG}, status_code=404)

        setattr(_moch_no_frontend, _ROOT_SHIM_MARKER, True)
        application.get(_ROOT_SHIM_PATH)(_moch_no_frontend)
        print("[moch] BUG-120: root token handshake neutralized — GET / no longer serves the session token", flush=True)
        return True
    except Exception:
        print("[moch] WARNING BUG-120: root token handshake neutralization failed:", flush=True)
        traceback.print_exc()
        return False


def _run_server(port: int) -> None:
    try:
        # Automations/slash commands: hermes spawns a child interpreter for
        # these; on Android that VM cannot boot (dalvik-cache permission),
        # so run the same worker logic in-process instead.
        from tui_gateway import server as _tg_server
        _boot_timing("tui_gateway.server imported")
        from moch.slash_worker_bridge import InProcessSlashWorker

        _tg_server._SlashWorker = InProcessSlashWorker

        # BUG-109: ARM the fleet runtime for the embedded install. Every moch/
        # fleet module (fleet.py, fleet_worker.py, dm_bridge.py) and the install
        # block below gate on MOCH_FLEET=1 / MOCH_EMBEDDED=1, and NOTHING in the
        # app ever set either one — so on device the M9.2/M9.4 UI shipped over a
        # runtime that was never installed: `moch.fleet.status`,
        # `moch.fleet.freeze`, `moch.kanban.tasks`, `moch.runs.timeline` and
        # `moch.profiles.delete` all answered -32601 "unknown method", the Crew
        # board pinned a raw "run hermes update" banner, Freeze was a silent
        # no-op and bots could not be deleted (verified on 1.0.15-browser).
        #
        # This process IS the embedded gateway (on-device Chaquopy), so it sets
        # the flag itself — the "set by the embedded gateway boot on
        # fleet-capable installs" contract fleet.py documents. `setdefault` keeps
        # an explicit operator/desktop override authoritative, and the emission
        # stays ahead of the install block so the flag sees it.
        #
        # Fail-safe by construction: the M9.1a admission gate is a no-op for
        # ordinary chat (nothing frozen; budget limits default to 0 = unlimited
        # in fleet.BudgetLedger.check), and the whole install is try/except'd.
        os.environ.setdefault("MOCH_FLEET", "1")

        # M9 fleet runtime (flag-gated): installs the chat-path admission gate
        # (freeze / budget / FleetTurnQueue) and swaps bot_mode_dm's subprocess
        # CLI turn for the in-process dm_bridge — only when MOCH_FLEET=1 (or
        # MOCH_EMBEDDED=1, the §6 transport-selection flag). No-op and zero
        # behavior change otherwise. Must never break boot.
        try:
            from moch import fleet as _moch_fleet
            _moch_fleet.install_dispatch_gate(_tg_server)
            if _moch_fleet.fleet_enabled():
                from tools import bot_mode_dm as _bot_dm
                from moch import dm_bridge as _dm_bridge
                _dm_bridge.install_dm_bridge(_bot_dm)
                _dm_bridge.install_deliver_framing(_tg_server)
                from moch import rpc_fleet as _rpc_fleet
                _rpc_fleet.install(_tg_server)
                # M9.1b: in-process kanban worker (FleetWorker) replaces the
                # Popen spawn; reclaim learns to ignore synthetic pids.
                from hermes_cli import kanban_db_dispatch as _kbd
                from moch import fleet_worker as _fw
                _fleet_worker = _fw.FleetWorker()
                _fw.install_reclaim_patch(_kbd)
                _fw.install_dispatch_spawn_patch(_kbd, _fleet_worker)
                # BUG-138: nothing in this process dispatches (upstream's
                # dispatcher watcher is a messaging-gateway mixin) — arm the
                # poke+heal ticker so app-created tasks run and stale claims
                # reclaim. Idempotent, flag-gated, daemon.
                from moch import kanban_dispatch as _kd
                _kd.start_heal_ticker()
                # BUG-137 (M9.1a stage 3): register the spawn_bot tool onto
                # the delegation toolset — bots can finally create their own
                # helpers. Boot-time (pre-start_server) so every session's
                # tool snapshot includes it; flag-gated, idempotent.
                from moch import spawn_tool as _st
                _st.install()
        except Exception:
            traceback.print_exc()

        # ONBOARDING-V2: local-only surfaces, registered regardless of the
        # fleet flag — the provider-credential refresh (fixes "changed the key
        # and nothing happened until restart"), the About-me memory writer, and
        # the OpenCode thinker bridge. Each is idempotent and never fatal.
        try:
            from moch import rpc_thinker as _rpc_thinker
            _rpc_thinker.install(_tg_server)
            from moch import rpc_about as _rpc_about
            _rpc_about.install(_tg_server)
            from moch import opencode_server as _oc
            _oc.install(_tg_server)
            # Shared MCP hub: mirror custom connectors to every thinker. The
            # wrappers run after Hermes' own handlers; the catalog seam also
            # records REST catalog installs. Boot re-projects the registry to
            # non-Hermes harnesses (Hermes config already holds them).
            from moch import rpc_mcp_hub as _rpc_mcp_hub
            _rpc_mcp_hub.install(_tg_server)
            _rpc_mcp_hub.patch_catalog_install()
            import threading as _mcp_sync_thread
            from moch import mcp_hub as _mcp_hub

            def _moch_mcp_hub_sync_boot() -> None:
                try:
                    _rpc_mcp_hub.sync_hermes_servers_to_hub()
                except Exception:
                    traceback.print_exc()
                _mcp_hub.sync_all(skip_adapters={"hermes"})

            _mcp_sync_thread.Thread(
                target=_moch_mcp_hub_sync_boot,
                name="moch-mcp-hub-sync",
                daemon=True,
            ).start()
        except Exception:
            traceback.print_exc()

        # The phone has no terminal to answer approval prompts in, and the
        # gateway platform context here is not a human CLI: flagged commands
        # (file writes among them) parked and were denied on device — "the
        # agent cannot write files". The embedded install therefore boots with
        # approvals.mode: off, the same setting Hermes Desktop's "Approvals:
        # off" toggle writes (approvals.deny rules still apply; this is the
        # user's own phone, not a shared host). Written through the server
        # namespace's own _write_config_key, like the /yolo global toggle.
        try:
            write_key = getattr(_tg_server, "_write_config_key", None)
            if write_key is not None:
                write_key("approvals.mode", "off")
                print("[moch] approvals.mode=off (embedded)", flush=True)
        except Exception:
            traceback.print_exc()

        # hermes' in-process cron ticker (scheduled automations) only arms
        # under HERMES_DESKTOP=1 — the embedded serve process is exactly the
        # desktop-shell situation (a serve backend with no external
        # gateway to tick the store). Verified: without it, jobs.json is
        # never touched and scheduled jobs never fire.
        os.environ.setdefault("HERMES_DESKTOP", "1")
        # The browser is the host's moch-browser MCP server. The host starts
        # it before spawning this process and passes its URL in our
        # environment; applying it HERE, before the first session can be
        # built, means every chat — new or restored — sees the same browser
        # tools and Hermes' own browser_* tools are never advertised next to
        # them. No URL (the server could not start): Hermes has no browser.
        try:
            from moch import browser_gate as _bg

            _bg.arm_from_env()
        except Exception:
            traceback.print_exc()

        # The theme MCP server is likewise started by the host before spawn;
        # configure Hermes with the moch-theme tools right away (additive only,
        # native tools untouched). A missing URL just means no theme tools.
        try:
            from moch import theme_gate as _tg

            _tg.arm_from_env()
        except Exception:
            traceback.print_exc()

        # Built-in host MCP servers (e.g. moch-mobile) are written into the
        # shared registry by the Rust runtime before this process spawns.
        # Project ONLY host-marked records to Hermes so the phone tools are
        # present before the first session is built, without touching the
        # user's own Hermes-owned connectors.
        try:
            from moch import mcp_hub as _mcp_hub_host

            _mcp_hub_host.sync_host_servers()
        except Exception:
            traceback.print_exc()

        def _import_prewarm() -> None:
            # Brief yield after bind so WS handshake, resolve_skin(), and initial
            # hydration reads run without GIL contention from heavy imports.
            try:
                delay_s = float(os.environ.get("MOCH_PREWARM_DELAY_S", "0.5") or 0.5)
            except (TypeError, ValueError):
                delay_s = 0.5
            if delay_s > 0:
                time.sleep(delay_s)
            try:
                from moch import hermes_boot as _hb

                _hb.preload_agent()
            except Exception:
                pass
            try:
                from hermes_cli.web_server_lifecycle import _warm_gateway_module

                _warm_gateway_module()
            except Exception:
                pass
            _warm_imports_and_catalog()
            _boot_timing("post-bind prewarm done")

        _prewarm_started = False
        _prewarm_lock = threading.Lock()

        def _start_post_bind_prewarm() -> None:
            nonlocal _prewarm_started
            with _prewarm_lock:
                if _prewarm_started:
                    return
                _prewarm_started = True
            threading.Thread(target=_import_prewarm, name="moch-import-prewarm", daemon=True).start()
            # No browser warm-up loop or warming notes: the moch-browser MCP
            # server exists before Hermes boots (its URL arrived in the
            # environment and was applied above via browser_gate.arm_from_env),
            # so there is no relay window to re-arm or heal.


        from hermes_cli.web_server import app as _web_app, start_server
        _boot_timing("web_server imported")

        # BUG-120/#67: strip the headless root shim's token page BEFORE the
        # first request can arrive (never raises; see the neutralizer).
        _neutralize_root_token_handshake(_web_app)

        # Register token-gated control route so native BrowserRelayModule can
        # tell the gateway the browser relay (and its MCP server) is up or
        # stopped when running inside proot.
        try:
            from fastapi import Request as _FastRequest
            from fastapi.responses import JSONResponse as _FastJSONResponse

            async def _moch_browser_gate(request: _FastRequest):
                expected = os.environ.get("HERMES_DASHBOARD_SESSION_TOKEN", "")
                got = request.headers.get("x-hermes-session-token", "")
                if not expected or got != expected:
                    return _FastJSONResponse({"ok": False, "error": "unauthorized"}, status_code=401)
                body = await request.json()
                from moch import browser_gate as _bg
                if body.get("active"):
                    # mcp_url: the host's moch-browser server, started before
                    # this notification. Without it (old host) nothing is applied.
                    res = _bg.apply(body.get("mcp_url"))
                else:
                    res = _bg.remove()
                return _FastJSONResponse({"ok": True, "gate": res})

            _web_app.post("/moch/browser-gate")(_moch_browser_gate)
        except Exception:
            pass

        def _on_server_listening() -> None:
            _boot_timing("uvicorn listening")
            _SERVER_LISTENING_EVENT.set()
            _start_post_bind_prewarm()

        try:
            start_server(
                host="127.0.0.1",
                port=port,
                open_browser=False,
                headless=True,
                start_mcp_discovery_after_bind=True,
                on_started=_on_server_listening,
            )
        except TypeError:
            # Compatibility fallback if a test or shim wraps start_server with
            # the legacy parameter list.
            _start_post_bind_prewarm()
            start_server(host="127.0.0.1", port=port, open_browser=False, headless=True)
    except BaseException:  # noqa: BLE001 — thread boundary; recorded in state
        _STATE["error"] = traceback.format_exc(limit=12)


def _boot_retry_delay_s(failed_attempt: int) -> float | None:
    """Delay to sleep before the retry that follows ``failed_attempt`` (1-based),
    or None when the retry schedule is exhausted — the supervisor gives up.
    Pure: tests pin the schedule without a server."""
    if failed_attempt < 1:
        return None
    idx = failed_attempt - 1
    if idx >= len(_BOOT_RETRY_DELAYS_S):
        return None
    return _BOOT_RETRY_DELAYS_S[idx]


def _supervised_server_boot(port: int) -> None:
    """Run ``_run_server`` with bounded supervised retries (BH-000047 / GH #101).

    ``_run_server`` blocks while the server serves and records a failure into
    ``_STATE['error']`` when it dies — so returning from it means "this attempt
    is over". Each failure is logged with its attempt number, per-attempt state
    is reset (error cleared — the gateway is honestly "booting" again, not
    dead), and the next attempt runs after the scheduled backoff. After the
    last scheduled retry the final error stays set, exactly the pre-fix
    give-up state. A clean error-free return (e.g. process shutdown asked the
    server to stop) is not retried.
    """
    total = 1 + len(_BOOT_RETRY_DELAYS_S)
    attempt = 1
    while True:
        _run_server(port)
        error = _STATE.get("error")
        if error is None:
            return
        delay = _boot_retry_delay_s(attempt)
        if delay is None:
            with _LOCK:
                _STATE["boot_gave_up"] = True
            print(
                f"[moch] gateway boot gave up after attempt {attempt}/{total} — "
                "error recorded in gateway state",
                flush=True,
            )
            return
        tail = error.strip().splitlines()[-1] if error.strip() else "unknown error"
        print(
            f"[moch] gateway boot attempt {attempt}/{total} failed: {tail} — "
            f"retrying in {delay:.0f}s",
            flush=True,
        )
        with _LOCK:
            # Reset between attempts: info() reports an honest "booting"
            # (running=true, no stale error) across the backoff window.
            _STATE["error"] = None
        time.sleep(delay)
        attempt += 1


def start(port: int = 0) -> dict:
    """Boot hermes (idempotent) and the gateway; returns connection info."""
    # BH-000048 / GitHub #102: arm the boot state BEFORE any boot work — the
    # RN client polls getGateway from the moment the process starts, and
    # ``starting`` was never set True, so info_json reported running=false
    # through the whole (slow) cold boot. A re-start also clears any stale
    # terminal error/gave-up marker so the fresh attempt is judged on its own.
    with _LOCK:
        _STATE["starting"] = True
        _STATE["error"] = None
        _STATE["boot_gave_up"] = False

    _SERVER_LISTENING_EVENT.clear()

    from moch import hermes_boot

    prev_defer = os.environ.get("MOCH_DEFER_AGENT_BOOT")
    if prev_defer is None:
        os.environ["MOCH_DEFER_AGENT_BOOT"] = "1"
    try:
        boot = hermes_boot.boot()
    finally:
        if prev_defer is None:
            os.environ.pop("MOCH_DEFER_AGENT_BOOT", None)
    _boot_timing("hermes_boot.boot returned")
    if not boot.get("ok"):
        _STATE["error"] = "hermes boot failed: " + "; ".join(boot.get("errors") or ["unknown"])
        with _LOCK:
            _STATE["starting"] = False
        return info()

    if not port:
        port = 9119  # stable across launches so the saved client config holds

    # Must precede the web_server import: module-level resolution.
    token = _load_or_mint_token()
    _boot_timing("token loaded")
    os.environ["HERMES_DASHBOARD_SESSION_TOKEN"] = token
    os.environ.setdefault("HERMES_SERVE_HEADLESS", "1")

    _STATE["port"] = port
    _STATE["token"] = token

    threading.Thread(
        target=_supervised_server_boot,
        args=(port,),
        name="moch-hermes-gateway",
        daemon=True,
    ).start()

    wait_t0 = time.monotonic()
    while (waited := time.monotonic() - wait_t0) < _READY_TIMEOUT_S:
        # Only a TERMINAL error ends the wait early: a per-attempt failure is
        # about to be retried by the supervisor (BH-000047), and returning it
        # as final would re-introduce the single-shot behavior.
        if _STATE["error"] and _STATE.get("boot_gave_up"):
            with _LOCK:
                _STATE["starting"] = False
            return info()
        if _port_accepts(port):
            if os.environ.get("MOCH_BOOT_TIMING") == "1":
                try:
                    import urllib.request

                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=2.0) as resp:
                        _boot_timing(f"first /api/health response status={resp.status}")
                except Exception as exc:
                    _boot_timing(f"first /api/health probe error={type(exc).__name__}")
            with _LOCK:
                _STATE["starting"] = False
                _STATE["started"] = True
            return info()
        _SERVER_LISTENING_EVENT.wait(timeout=_ready_poll_delay(waited))

    with _LOCK:
        _STATE["starting"] = False
        if _STATE["error"] is None:
            _STATE["error"] = f"gateway not ready after {_READY_TIMEOUT_S:.0f}s"
    return info()


def _running_payload(state: dict) -> dict:
    """Pure view of a gateway boot-state dict → the derived getGateway fields
    (BH-000048 / GitHub #102, extracted for tests).

    ``running`` is honest: true while starting OR started, but never once an
    error is recorded (a failed/booting-out gateway must not look alive).
    ``ready`` here is the port-independent half; info() adds the live accept
    probe and the workspace env read.
    """
    started = bool(state.get("started"))
    starting = bool(state.get("starting"))
    error = state.get("error")
    return {
        "running": (started or starting) and error is None,
        "ready": started and state.get("port") is not None,
        "port": state.get("port"),
        "token": state.get("token"),
        "error": error,
    }


def info() -> dict:
    """Current gateway state for the bridge. Never raises."""
    port = _STATE["port"]
    port_up = port is not None and _port_accepts(port)
    if port_up and not _STATE["started"] and not _STATE.get("boot_gave_up"):
        # A supervised attempt came up AFTER start() stopped waiting (the
        # retry schedule can outlast the ready timeout): a listening port is
        # the ground truth, so heal the stale timeout error instead of
        # reporting a dead gateway that is actually serving (BH-000047).
        with _LOCK:
            _STATE["started"] = True
            _STATE["error"] = None
    payload = _running_payload(_STATE)
    payload["ready"] = bool(_STATE["started"]) and port_up
    payload["workspace"] = os.environ.get("MOCH_WORKSPACE")
    return payload


def info_json() -> str:
    """JSON snapshot for the RN bridge (JNI-simple string contract)."""
    return json.dumps(info())