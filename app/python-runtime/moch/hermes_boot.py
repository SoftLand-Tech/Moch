"""Milestone 2: boot the vendored hermes agent runtime inside the app.

Runs on the HermesRuntime background thread (never UI/JS). Establishes the
app-private hermes home, imports the real agent module tree (``run_agent``),
and reports exactly what loaded and what failed — the report is the
Milestone 2 acceptance evidence in logcat.

The hermes source ships as its own Chaquopy source root (``app/hermes-src``,
flat layout), so its modules sit on ``sys.path`` next to this package with no
sys.path manipulation. Dependencies come from
``requirements-embedded.txt``; jiter is intentionally absent until
Milestone 3 wheels exist, and ``agent.jiter_preload`` degrades cleanly.
"""

from __future__ import annotations

import importlib
import json
import os
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

_BOOT_REPORT: dict | None = None
_PRELOAD_LOCK = threading.Lock()
_AGENT_PRELOADED = False


def _boot_timing(stage: str) -> None:
    if os.environ.get("MOCH_BOOT_TIMING") == "1":
        try:
            t0 = float(os.environ.get("MOCH_BOOT_T0") or "")
        except ValueError:
            t0 = time.monotonic()
        dt_ms = (time.monotonic() - t0) * 1000.0
        print(f"[moch-boot-timing] py +{dt_ms:7.1f}ms {stage}", file=sys.stderr, flush=True)


def _vendor_stamp() -> dict:
    """VENDOR.json lives at the root of the vendored hermes tree."""
    for entry in sys.path:
        try:
            stamp = Path(entry) / "VENDOR.json"
            if stamp.is_file():
                return json.loads(stamp.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001 — stamp is diagnostic only
            continue
    return {}


def _hermes_home() -> Path:
    """The home hermes itself uses: ``$HERMES_HOME`` or ``<HOME>/.hermes``.

    On Android, Chaquopy sets ``HOME`` to the app's internal files dir, so
    hermes' platform default is ``files/.hermes`` (no scoped-storage
    permissions needed). M5 shipped with a ``<HOME>/Moch`` default that
    diverged from what hermes actually used — cron/state/sessions landed in
    ``.hermes`` while our watchers looked at ``Moch/`` (the silent
    automation-knock bug). Mirror hermes' own resolution exactly.
    """
    override = os.environ.get("HERMES_HOME")
    if override:
        return Path(override)
    return Path(os.environ.get("HOME", ".")) / ".hermes"


def _prepare_home(home: Path) -> None:
    home.mkdir(parents=True, exist_ok=True)
    # Pin hermes to the resolved home explicitly (idempotent; equals its own
    # platform default — belt and braces against env drift on Android).
    os.environ.setdefault("HERMES_HOME", str(home))
    # Workspace (M5): new sessions' default cwd. Rooting happens app-side —
    # the client passes cwd=<workspace> on session.create (hermes treats an
    # explicit existing dir as a persistent session workspace).
    # NOTE: os.chdir(workspace) and TERMINAL_CWD both deadlocked
    # session.create in the embedded gateway (verified via thread dump);
    # the explicit-cwd path is exercised instead.
    workspace = home / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    os.environ["MOCH_WORKSPACE"] = str(workspace)
    # The embedded guest's HOME is /root (linux_env v6 seeds credentials there), NOT the
    # workspace. Without this, the agent can read `~` as the project and root file/terminal
    # work in /root instead of the session's cwd. Embedder hint only: an explicit
    # HERMES_ENVIRONMENT_HINT (container/deployment) always wins.
    os.environ.setdefault(
        "HERMES_ENVIRONMENT_HINT",
        "Embedded Moch runs inside a Linux guest whose HOME is /root. "
        "/root is the guest's home directory, not the workspace and not a project folder. "
        "The session's working directory (its project folder) is authoritative for file, "
        "shell and terminal work; use that directory, not /root.",
    )
    # BUG-118: the MCP Browse catalog reads optional-mcps manifests. The resolver
    # (hermes_constants._packaged_dir) already falls back to
    # <HERMES_HOME>/optional-mcps — but mcp_catalog passes the SOURCE-CHECKOUT
    # path as its default, and that directory does not exist inside the app, so
    # `list_catalog()` always answered [] and Connectors → Browse showed "Catalog
    # is empty" no matter what. Point the documented override at the app's own
    # home and create it, so curated manifests can ship there (or be dropped in
    # by hand) without touching the vendored resolver.
    optional_mcps = home / "optional-mcps"
    optional_mcps.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("HERMES_OPTIONAL_MCPS", str(optional_mcps))

    # BUG-132: every not-yet-bundled lazy feature would otherwise spawn a
    # runtime pip subprocess that can only fail on Android (compiled deps have
    # no PyPI wheels) — the prewarm loop's catalog rebuilds retried it on every
    # boot. With Tier A bundled (edge-tts/aiohttp/Pillow), fail FAST instead.
    os.environ.setdefault("HERMES_DISABLE_LAZY_INSTALLS", "1")
    in_proot = os.environ.get("MOCH_IN_PROOT", "").strip() == "1"
    # Moch Linux: when running host-side (Chaquopy), put linux/bin shims ahead
    # of system paths so `sh`/`bash` enter the guest. When already inside proot,
    # `/bin/bash` is native guest bash — never wrap in nested proot shims.
    if not in_proot:
        linux_bin = home / "linux" / "bin"
        if (home / "linux" / "rootfs").exists():
            try:
                from moch.linux_env import ensure_shims, shims_current

                if not shims_current(linux_bin):
                    ensure_shims()
            except Exception:  # noqa: BLE001 — routing falls back to native sh
                pass
        linux_bin_str = str(linux_bin)
        if linux_bin_str not in os.environ.get("PATH", ""):
            os.environ["PATH"] = linux_bin_str + ":" + os.environ.get("PATH", "")
        try:
            from moch.linux_env import _native_lib_dir

            os.environ.setdefault("MOCH_NATIVE_LIB_DIR", _native_lib_dir())
        except Exception:  # noqa: BLE001 — java bridge not ready; bootstrap() seeds it
            pass
        if os.path.exists("/system/bin/sh"):
            os.environ["HERMES_EXEC_TRAMPOLINE"] = "/system/bin/sh"
        android_data = home / "cache" / "android-data"
        (android_data / "dalvik-cache").mkdir(parents=True, exist_ok=True)
        os.environ["ANDROID_DATA"] = str(android_data)
    # before importing run_agent and reset tempfile's cache so it takes hold.
    scratch = home / "cache" / "scratch"
    scratch.mkdir(parents=True, exist_ok=True)
    os.environ["TMPDIR"] = str(scratch)
    os.environ.setdefault("HERMES_SCRATCH_DIR", str(scratch))
    # Moch Browser: the Kotlin CdpRelay publishes its endpoint to
    # <home>/browser/relay.json. When present, point the stock browser tools
    # at it — no config edit, no schema change; the supervisor's
    # Moch-Browser-Level probe picks per-page (WebView) mode automatically.
    # Absent file ⇒ feature off, everything else unchanged (rollback = the
    # Browser screen simply never starts the relay).
    #
    # BUG-105: the file OUTLIVES the process — stop() never deletes it (the
    # token is deliberately stable per install) — so its presence only proves
    # the relay ran at SOME point. Arm solely when its `pid` is THIS process:
    # the relay is in-process (CdpRelay + this Python share the app pid), so
    # a stale pid means the relay is DOWN right now. Arming on a stale file
    # advertised the browser tools against a dead endpoint after every app
    # restart, and every call died as "No browser page…" (the "the browser
    # is dead" report). The live flip stays BrowserRelayModule →
    # moch.browser_gate.activate on relay start: opening the Browser screen
    # arms the tools mid-session with no restart, in either open order. A
    # preset BROWSER_CDP_URL (manual PC runs) is left untouched here either
    # way — this branch only ever arms FROM the file.
    _arm_browser_gate_from_relay_file(home)
    tempfile.tempdir = None


def _arm_browser_gate_from_relay_file(home) -> None:
    """BUG-105/BUG-132: arm the browser gate from a live-process relay.json.

    Idempotent and safe to call repeatedly — including LATE in boot (the
    gateway re-invokes this right before start_server), which closes the
    cold-start race where CdpRelay.start lands after this file was first
    read: a relay started mid-boot then writes the CURRENT pid, and this
    re-check picks it up instead of leaving the gateway serving an
    un-armed catalog.
    """
    try:
        relay_state = home / "browser" / "relay.json"
        if relay_state.exists():
            import json as _json

            relay = _json.loads(relay_state.read_text(encoding="utf-8"))
            _port, _token = int(relay.get("port") or 0), str(relay.get("token") or "")
            _pid = int(relay.get("pid") or 0)
            expected_pid = int(os.environ.get("MOCH_HOST_PID") or os.getpid())
            if _port > 0 and _token and _pid == expected_pid:
                os.environ["BROWSER_CDP_URL"] = f"http://127.0.0.1:{_port}/{_token}"
                os.environ.setdefault("MOCH_BROWSER_RELAY", "1")
    except Exception:  # noqa: BLE001 — never let the browser feature break boot
        pass


def _import_agent_tree(report: dict) -> None:
    """Import ``run_agent`` + check ``jiter_preload`` (heavy agent tree)."""
    global _AGENT_PRELOADED
    before = set(sys.modules)
    import run_agent  # noqa: F401 — the real hermes agent module tree

    report["newModules"] = len(set(sys.modules) - before)
    report["deferred"] = False
    try:
        from agent import jiter_preload

        report["jiter"] = bool(jiter_preload._JITER_PRELOADED)
    except Exception:  # noqa: BLE001 — diagnostic only
        report["jiter"] = False
    _AGENT_PRELOADED = True


def preload_agent() -> dict:
    """Finish deferred ``run_agent`` + ``jiter_preload`` import off the listen path.

    Idempotent and thread-safe. Safe to call after the gateway port is already
    serving: first agent construction (``from run_agent import AIAgent``) shares
    Python's module import lock if it races preloading.
    """
    global _BOOT_REPORT
    with _PRELOAD_LOCK:
        if _AGENT_PRELOADED and _BOOT_REPORT is not None:
            return _BOOT_REPORT
        if _BOOT_REPORT is None:
            _BOOT_REPORT = {
                "ok": True,
                "version": version(),
                "commit": (_vendor_stamp().get("commit") or "unknown")[:7],
                "home": str(_hermes_home()),
                "jiter": False,
                "errors": [],
            }
        try:
            _import_agent_tree(_BOOT_REPORT)
            _boot_timing("hermes_boot.preload_agent done")
        except Exception:  # noqa: BLE001 — background prewarm must not crash caller
            _BOOT_REPORT.setdefault("errors", []).append(traceback.format_exc(limit=12))
        return _BOOT_REPORT


def boot() -> dict:
    """Establish the hermes home and import (or defer) the vendored runtime; idempotent."""
    global _BOOT_REPORT
    if _BOOT_REPORT is not None:
        return _BOOT_REPORT
    stamp = _vendor_stamp()
    report: dict = {
        "ok": False,
        "version": stamp.get("version", "unknown"),
        "commit": (stamp.get("commit") or "unknown")[:7],
        "home": None,
        "jiter": False,
        "errors": [],
    }
    try:
        home = _hermes_home()
        _prepare_home(home)
        report["home"] = str(home)
        _boot_timing("hermes_boot._prepare_home done")

        if os.environ.get("MOCH_DEFER_AGENT_BOOT") == "1":
            # Defer the heavy run_agent/model_tools/jiter import tree until
            # after the gateway socket is listening.
            report["ok"] = True
            report["deferred"] = True
            _boot_timing("hermes_boot.boot deferred run_agent")
        else:
            _import_agent_tree(report)
            report["ok"] = True
            _boot_timing("hermes_boot.boot done")
    except Exception:  # noqa: BLE001 — the report IS the error surface
        report["errors"].append(traceback.format_exc(limit=12))

    _BOOT_REPORT = report
    return report


def version() -> str:
    """Vendored hermes version string for the Kotlin status probe."""
    return str(_vendor_stamp().get("version") or "unknown")


def status() -> dict:
    """Cheap status for the bridge: no imports, no boot side effects."""
    return {
        "booted": bool(_BOOT_REPORT and _BOOT_REPORT.get("ok")),
        "version": version(),
    }
