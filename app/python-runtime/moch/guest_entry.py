"""Entry point for running Moch's embedded Hermes gateway inside proot Ubuntu."""

from __future__ import annotations

import os
import signal
import sys
import time


def main() -> int:
    control_url = os.environ.get("MOCH_CONTROL_URL", "").strip()
    control_token = os.environ.get("MOCH_CONTROL_TOKEN", "").strip()
    if control_url and control_token:
        from moch import cron_knocks

        cron_knocks.start_http(control_url, control_token)

    port = int(os.environ.get("MOCH_HERMES_PORT", "9119") or "9119")

    from moch import gateway_server

    info = gateway_server.start(port=port)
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
