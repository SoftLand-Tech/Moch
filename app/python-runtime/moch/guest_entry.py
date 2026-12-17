"""Entry point for running Moch's embedded Hermes gateway inside proot Ubuntu."""

from __future__ import annotations

import os
import signal
import sys
import time

_BOOT_T0 = time.monotonic()
os.environ.setdefault("MOCH_BOOT_T0", repr(_BOOT_T0))


def _boot_timing(stage: str) -> None:
    if os.environ.get("MOCH_BOOT_TIMING") == "1":
        dt_ms = (time.monotonic() - _BOOT_T0) * 1000.0
        print(f"[moch-boot-timing] py +{dt_ms:7.1f}ms {stage}", file=sys.stderr, flush=True)


def main() -> int:
    _boot_timing("python guest_entry started")
    control_url = os.environ.get("MOCH_CONTROL_URL", "").strip()
    control_token = os.environ.get("MOCH_CONTROL_TOKEN", "").strip()
    if control_url and control_token:
        from moch import cron_knocks

        cron_knocks.start_http(control_url, control_token)

    port = int(os.environ.get("MOCH_HERMES_PORT", "9119") or "9119")

    # Let the gateway bind and serve /api/health + /api/ws before importing the
    # full run_agent + tool-registry tree (preloaded post-bind on a daemon thread).
    os.environ.setdefault("MOCH_DEFER_AGENT_BOOT", "1")

    from moch import gateway_server

    _boot_timing("gateway_server imported")
    info = gateway_server.start(port=port)
    _boot_timing(f"gateway_server.start returned ready={info.get('ready')}")
    if not info.get("ready") and info.get("error"):
        print(f"[moch-guest] gateway failed to start: {info['error']}", file=sys.stderr, flush=True)
        return 1

    stop = False

    def _on_sig(_signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, _on_sig)
    signal.signal(signal.SIGINT, _on_sig)

    while not stop:
        time.sleep(1.0)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
