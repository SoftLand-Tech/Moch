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
import shutil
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


def _vendored_root() -> Path | None:
    """The vendored hermes tree root: the sys.path entry holding VENDOR.json."""
    for entry in sys.path:
        try:
            if (Path(entry) / "VENDOR.json").is_file():
                return Path(entry)
        except Exception:  # noqa: BLE001 — stamp is diagnostic only
            continue
    return None


def _vendor_stamp() -> dict:
    """VENDOR.json lives at the root of the vendored hermes tree."""
    root = _vendored_root()
    if root is not None:
        try:
            return json.loads((root / "VENDOR.json").read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001 — stamp is diagnostic only
            pass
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
    # The catalog ships IN the vendored tree (app/hermes-src/optional-mcps),
    # but mcp_catalog._catalog_root reads exactly ONE root (the env var wins
    # in hermes_constants._packaged_dir). Seed the bundled entries into the
    # home dir (never overwriting a hand-dropped entry) and keep the override
    # there, so bundled + hand-dropped entries coexist.
    _seed_bundled_mcps(optional_mcps)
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
    # Moch Browser: nothing to arm here any more. The browser is the host's
    # `moch-browser` MCP server; the host starts it before this process is
    # spawned and passes its URL in MOCH_BROWSER_MCP_URL, which the gateway
    # applies right before it starts serving (moch.browser_gate.arm_from_env).
    # The same applies to the host's `moch-theme` server via MOCH_THEME_MCP_URL
    # (moch.theme_gate.arm_from_env).
    tempfile.tempdir = None


def _seed_bundled_mcps(optional_mcps: Path) -> None:
    """Seed the vendored catalog (app/hermes-src/optional-mcps/<name>/) into the
    home optional-mcps dir, one <name>/ at a time. An existing target with a
    manifest is never touched — a hand-dropped entry or a previous boot's seed
    wins — so a steady-state boot scans the vendored dir and copies nothing. A
    target WITHOUT a manifest is an interrupted seed: list_catalog skips those
    directories, so leaving it would hide that bundled entry on every later
    boot. Re-seed it instead. Copy, never symlink: the vendored paths live
    inside the APK's assets and are not stable on Android.
    """
    vendored = _vendored_root()
    if vendored is None:
        return
    bundled = vendored / "optional-mcps"
    if not bundled.is_dir():
        return
    for entry in bundled.iterdir():
        try:
            if not entry.is_dir() or not (entry / "manifest.yaml").is_file():
                continue
            target = optional_mcps / entry.name
            if target.exists():
                if (target / "manifest.yaml").is_file():
                    continue
                # Partial seed from an interrupted copy: list_catalog skips
                # manifest-less dirs, so it would never appear in Browse.
                shutil.rmtree(target)
            shutil.copytree(entry, target)
        except Exception:  # noqa: BLE001 — a failed seed must never break boot
            continue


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
