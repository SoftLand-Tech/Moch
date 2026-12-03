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
import traceback
from pathlib import Path

_BOOT_REPORT: dict | None = None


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
    # The catalog ships IN the vendored tree now (app/hermes-src/optional-mcps,
    # synced by embedded/vendor-hermes.sh), but mcp_catalog._catalog_root reads
    # exactly ONE root (the env var wins in hermes_constants._packaged_dir) —
    # pointing it at the vendored tree hides any hand-dropped entry in the home
    # dir, and pointing it at the home dir hides the bundled ones. So bundle INTO
    # the single root instead: seed the vendored entries into the home dir
    # (never overwriting what's already there) and keep the override at the home
    # dir unconditionally — hand-dropped and bundled entries then coexist.
    _seed_bundled_mcps(optional_mcps)
    os.environ.setdefault("HERMES_OPTIONAL_MCPS", str(optional_mcps))

    # BUG-132: every not-yet-bundled lazy feature would otherwise spawn a
    # runtime pip subprocess that can only fail on Android (compiled deps have
    # no PyPI wheels) — the prewarm loop's catalog rebuilds retried it on every
    # boot. With Tier A bundled (edge-tts/aiohttp/Pillow), fail FAST instead.
    os.environ.setdefault("HERMES_DISABLE_LAZY_INSTALLS", "1")
    # Moch Linux: if the guest is installed, its shim dir goes AHEAD of the
    # system paths so every `sh`/`bash` resolution lands in the guest. Before
    # install the dir doesn't exist and the entry is inert.
    linux_bin = home / "linux" / "bin"
    if (home / "linux" / "rootfs").exists():
        # Repair gate (M8 §4.5.3): shims missing OR their format marker
        # absent/stale — M7.5 format-1 bodies bake the app-data loader path,
        # dead under untrusted_app (targetSdk 29+). Without this gate,
        # existing installs keep EACCES-ing forever after the M8 update:
        # the wizard says "Already installed" and nothing prompts a
        # bootstrap() re-run. Tiny idempotent files either way.
        try:
            from moch.linux_env import ensure_shims, shims_current

            if not shims_current(linux_bin):
                ensure_shims()
        except Exception:  # noqa: BLE001 — routing falls back to native sh
            pass
    linux_bin_str = str(linux_bin)
    if linux_bin_str not in os.environ.get("PATH", ""):
        os.environ["PATH"] = linux_bin_str + ":" + os.environ.get("PATH", "")
    # M8 (targetSdk 36) env exports the guest launch chain depends on.
    # 1. MOCH_NATIVE_LIB_DIR — the shim resolves PROOT_LOADER through it at
    #    RUNTIME (nativeLibraryDir is re-randomized on every app update, so
    #    it is never persisted into any file). Steady-state exporter: the
    #    shim runs at every boot, while bootstrap()/ensure_shims() only run
    #    at provisioning or repair. If the Chaquopy java bridge is not ready
    #    yet, leave unset — bootstrap() seeds it later (§4.3).
    try:
        from moch.linux_env import _native_lib_dir

        os.environ.setdefault("MOCH_NATIVE_LIB_DIR", _native_lib_dir())
    except Exception:  # noqa: BLE001 — java bridge not ready; bootstrap() seeds it
        pass
    # 2. HERMES_EXEC_TRAMPOLINE — hermes execs the resolved shell (our PATH
    #    shim, an app-data script) through /system/bin/sh: the kernel cannot
    #    execve an app-data script under untrusted_app, but /system/bin/sh
    #    (a system file) reading it is fine. UNCONDITIONAL, not gated on the
    #    guest existing: the setup wizard provisions the guest mid-session
    #    in this same process and boot() never re-runs _prepare_home — a
    #    shim-gated trampoline would leave the agent's first post-wizard
    #    commands dying EACCES until a manual restart.
    if os.path.exists("/system/bin/sh"):
        os.environ["HERMES_EXEC_TRAMPOLINE"] = "/system/bin/sh"
    # Android child-VM shim (M5 hotfix): hermes spawns child interpreters
    # (slash worker = automations "Run now", cron jobs, one-shots) via
    # sys.executable, which under Chaquopy is an app_process64 launcher. The
    # child VM needs a writable dalvik-cache; default $ANDROID_DATA (/data)
    # is root-only and the spawn died with "Error changing dalvik-cache
    # ownership: Permission denied". Point ANDROID_DATA at app storage.
    android_data = home / "cache" / "android-data"
    (android_data / "dalvik-cache").mkdir(parents=True, exist_ok=True)
    # Unconditional: the app process inherits ANDROID_DATA=/data from zygote,
    # and setdefault kept the unwritable root path (first hotfix miss).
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
            if _port > 0 and _token and _pid == os.getpid():
                os.environ["BROWSER_CDP_URL"] = f"http://127.0.0.1:{_port}/{_token}"
                os.environ.setdefault("MOCH_BROWSER_RELAY", "1")
    except Exception:  # noqa: BLE001 — never let the browser feature break boot
        pass


def boot() -> dict:
    """Import the vendored hermes runtime; idempotent, returns the report."""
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

        before = set(sys.modules)
        import run_agent  # noqa: F401 — the real hermes agent module tree

        report["newModules"] = len(set(sys.modules) - before)
        report["ok"] = True
        try:
            from agent import jiter_preload

            report["jiter"] = bool(jiter_preload._JITER_PRELOADED)
        except Exception:  # noqa: BLE001 — diagnostic only
            report["jiter"] = False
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
