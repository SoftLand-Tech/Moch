"""Post local notifications for finished cron executions (embedded mode).

hermes' ``deliver: local`` path has no live adapter under embedded serve, so
background jobs complete silently (execution recorded, output saved, no
knock). This bridge watches ``cron/executions.db`` in-process and calls an
injected Java notifier (Chaquopy interop) for each newly finished run — it
keeps working while the app is backgrounded because the foreground service
holds the process alive.
"""

from __future__ import annotations

import json
import sqlite3
import sys
import threading
import time
from pathlib import Path

POLL_S = 15.0

_state = {"started": False}
_lock = threading.Lock()
_notifiers: list = []
_seen: set[str] = set()


def start(notifier) -> None:
    """Register the Java notifier (idempotent) and arm the poll thread."""
    with _lock:
        if notifier is not None:
            _notifiers.append(notifier)
        if _state["started"]:
            return
        _state["started"] = True
    print(f"[cron-knocks] arming watcher (notifiers={len(_notifiers)})", file=sys.stderr, flush=True)
    threading.Thread(target=_loop, name="moch-cron-knocks", daemon=True).start()


class _HttpKnockNotifier:
    """Forwards cron knocks from inside proot to the host Rust control server."""

    def __init__(self, control_url: str, control_token: str) -> None:
        self._url = control_url.rstrip("/") + "/knock"
        self._token = control_token

    def knock(self, title: str, text: str) -> None:
        import urllib.request

        payload = json.dumps({"title": title, "text": text}).encode("utf-8")
        req = urllib.request.Request(
            self._url,
            data=payload,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-Moch-Control-Token": self._token,
            },
        )
        with urllib.request.urlopen(req, timeout=5):
            pass


def start_http(control_url: str, control_token: str) -> None:
    """Start the watcher forwarding knocks to the host control HTTP endpoint."""
    start(_HttpKnockNotifier(control_url, control_token))


def _jobs_by_id(home: Path) -> dict[str, str]:
    try:
        data = json.loads((home / "cron" / "jobs.json").read_text(encoding="utf-8"))
        return {
            str(j.get("id") or j.get("job_id")): str(j.get("name") or j.get("id") or "automation")
            for j in data.get("jobs", [])
        }
    except Exception:  # noqa: BLE001 — best effort naming
        return {}


def _read_finished(db: Path) -> list:
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5)
    try:
        return con.execute(
            "SELECT id, job_id, status, error, finished_at FROM executions"
            " WHERE status IN ('completed','failed')"
            " ORDER BY claimed_at DESC LIMIT 20"
        ).fetchall()
    finally:
        con.close()


def _loop() -> None:
    from moch import hermes_boot

    home = hermes_boot._hermes_home()
    db = home / "cron" / "executions.db"
    # Prime EXACTLY once, on the first loop iteration (~watcher start), even
    # when the DB does not exist yet: a fresh install's FIRST-ever execution
    # must still knock. (Priming on first successful read swallowed it.)
    primed = False
    ticks = 0
    while True:
        rows: list = []
        err = None
        try:
            if db.exists():
                rows = _read_finished(db)
            else:
                err = "db-missing"
        except Exception as exc:  # noqa: BLE001 — polling must never die
            rows = []
            err = f"{type(exc).__name__}: {exc}"
        ticks += 1
        if err and ticks % 40 == 1:
            print(f"[cron-knocks] read issue: {err} db={db}", file=sys.stderr, flush=True)
        if ticks % 40 == 0:
            print(f"[cron-knocks] alive: ticks={ticks} rows={len(rows)} seen={len(_seen)}", file=sys.stderr, flush=True)
        if not primed:
            _seen.update(str(r[0]) for r in rows)
            primed = True
        else:
            names = _jobs_by_id(home)
            for rid, job_id, status, error, _finished in reversed(rows):
                rid = str(rid)
                if rid in _seen:
                    continue
                _seen.add(rid)
                _notify(names.get(str(job_id), str(job_id or "automation")), str(status), error)
        time.sleep(POLL_S)


def _notify(name: str, status: str, error) -> None:
    failed = status != "completed"
    title = f"{name} {'failed' if failed else 'finished'}"
    text = (str(error)[:180] if error else "Automation ran on this phone.")
    print(f"[cron-knocks] firing knock: {title}", file=sys.stderr, flush=True)
    for n in list(_notifiers):
        try:
            # `knock`, never `notify`: java.lang.Object.notify() is final and
            # Chaquopy's overload dispatch on that name is unreliable.
            n.knock(title, text)
        except Exception as exc:  # noqa: BLE001 — one bad sink must not kill the rest
            print(f"[cron-knocks] notify failed: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
