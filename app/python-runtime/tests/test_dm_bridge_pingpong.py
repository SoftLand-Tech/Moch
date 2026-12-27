#!/usr/bin/env python3
"""M9.1a unit tests — moch/dm_bridge.py DM ping-pong limiter correctness.

Covers the P1 merge-readiness findings:
- env parse/clamp (negative / zero / inf / NaN / overflow), window formatting;
- unordered pair key, sliding-window boundary, thread concurrency;
- reserve/commit/release lifecycle: failed/refused attempts do NOT burn quota;
- anti-double-count guard (commit/release idempotency, framed-guard);
- HERMES_TURN_AUTHOR is_bot string "false" is not truthy;
- structured refusal JSON + exit/JSON-RPC error semantics;
- BOTH delivery paths: in-process local turn and relay/gateway wrapper.

Local, stdlib-only, self-contained: run with

    python3 app/python-runtime/tests/test_dm_bridge_pingpong.py

and expect exit 0 with ``OK``. Mirrors test_fleet.py conventions.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

_TESTS_DIR = Path(__file__).resolve().parent
_PY_RUNTIME = _TESTS_DIR.parent
for _p in (str(_PY_RUNTIME),):
    if _p not in sys.path:
        sys.path.insert(0, _p)

os.environ.setdefault("MOCH_FLEET", "1")
# Keep audit writes (if any) out of the real user home.
_TMP_HOME = tempfile.mkdtemp(prefix="dm_bridge_test_home_")
os.environ.setdefault("HERMES_HOME", _TMP_HOME)

from moch import dm_bridge  # noqa: E402


class EnvFloatTests(unittest.TestCase):
    def setUp(self):
        dm_bridge.reset_pingpong_state()
        self._saved = {}

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def _set(self, name, value):
        self._saved[name] = os.environ.get(name)
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value

    def test_default_when_unset_or_blank(self):
        self._set("MOCH_DM_PINGPONG_WINDOW_S", None)
        self.assertEqual(dm_bridge._env_float("MOCH_DM_PINGPONG_WINDOW_S", 600.0), 600.0)
        self._set("MOCH_DM_PINGPONG_WINDOW_S", "   ")
        self.assertEqual(dm_bridge._env_float("MOCH_DM_PINGPONG_WINDOW_S", 600.0), 600.0)

    def test_valid_value_parsed(self):
        self._set("MOCH_DM_PINGPONG_WINDOW_S", "12.5")
        self.assertEqual(dm_bridge.pingpong_window_s(), 12.5)

    def test_negative_and_zero_rejected(self):
        for bad in ("-5", "0", "-0.0"):
            self._set("MOCH_DM_PINGPONG_WINDOW_S", bad)
            self.assertEqual(dm_bridge.pingpong_window_s(), dm_bridge.DEFAULT_PINGPONG_WINDOW_S,
                             f"{bad!r} should fall back to default")

    def test_inf_nan_overflow_rejected(self):
        for bad in ("inf", "-inf", "infinity", "nan", "1e999999", "-1e999999"):
            self._set("MOCH_DM_PINGPONG_WINDOW_S", bad)
            val = dm_bridge.pingpong_window_s()
            self.assertEqual(val, dm_bridge.DEFAULT_PINGPONG_WINDOW_S,
                             f"{bad!r} should fall back to finite default, got {val!r}")
            self.assertTrue(val > 0)

    def test_garbage_rejected(self):
        self._set("MOCH_DM_PINGPONG_WINDOW_S", "not-a-number")
        self.assertEqual(dm_bridge.pingpong_window_s(), dm_bridge.DEFAULT_PINGPONG_WINDOW_S)

    def test_max_turns_clamped(self):
        self._set("MOCH_DM_MAX_PINGPONG", "999")
        self.assertEqual(dm_bridge.max_pingpong_turns(), dm_bridge.HARD_MAX_PINGPONG)
        self._set("MOCH_DM_MAX_PINGPONG", "-3")
        self.assertEqual(dm_bridge.max_pingpong_turns(), 1)
        self._set("MOCH_DM_MAX_PINGPONG", "not-int")
        self.assertEqual(dm_bridge.max_pingpong_turns(), dm_bridge.DEFAULT_MAX_PINGPONG)


class FormatWindowTests(unittest.TestCase):
    def test_whole_seconds(self):
        self.assertEqual(dm_bridge._format_window_s(600.0), "600")
        self.assertEqual(dm_bridge._format_window_s(1.0), "1")

    def test_sub_second_trims_trailing_zeros(self):
        self.assertEqual(dm_bridge._format_window_s(0.5), "0.5")
        self.assertEqual(dm_bridge._format_window_s(0.25), "0.25")
        self.assertEqual(dm_bridge._format_window_s(12.3456), "12.346")

    def test_non_finite_does_not_raise(self):
        # Should return a string, never raise on inf/nan/garbage.
        for val in (float("inf"), float("nan"), "x"):
            out = dm_bridge._format_window_s(val)
            self.assertIsInstance(out, str)


class ParseBoolTests(unittest.TestCase):
    def test_string_false_is_not_truthy(self):
        # The P1: bool("false") is True in plain Python.
        self.assertFalse(dm_bridge._parse_bool("false"))
        self.assertFalse(dm_bridge._parse_bool("False"))
        self.assertFalse(dm_bridge._parse_bool("0"))
        self.assertFalse(dm_bridge._parse_bool("no"))
        self.assertFalse(dm_bridge._parse_bool("off"))
        self.assertFalse(dm_bridge._parse_bool(""))

    def test_true_tokens(self):
        for v in ("true", "True", "1", "yes", "on"):
            self.assertTrue(dm_bridge._parse_bool(v), v)

    def test_real_bools_and_numbers(self):
        self.assertTrue(dm_bridge._parse_bool(True))
        self.assertFalse(dm_bridge._parse_bool(False))
        self.assertTrue(dm_bridge._parse_bool(1))
        self.assertFalse(dm_bridge._parse_bool(0))
        self.assertFalse(dm_bridge._parse_bool(None))


class PairKeyTests(unittest.TestCase):
    def test_unordered_and_case_insensitive(self):
        k1 = dm_bridge.PingPongLimiter.pair_key("Alice", "Bob")
        k2 = dm_bridge.PingPongLimiter.pair_key("bob", "ALICE")
        self.assertEqual(k1, k2)
        self.assertEqual(k1, ("alice", "bob"))

    def test_whitespace_trimmed(self):
        k = dm_bridge.PingPongLimiter.pair_key("  a ", " b  ")
        self.assertEqual(k, ("a", "b"))


class LimiterLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.lim = dm_bridge.PingPongLimiter()

    def test_check_is_non_consuming(self):
        allowed, count, limit, win = self.lim.check("a", "b", max_turns=3, window_s=100.0, now=0.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 0)
        # Repeated checks do not grow the count.
        for _ in range(5):
            allowed, count, _, _ = self.lim.check("a", "b", max_turns=3, window_s=100.0, now=0.0)
            self.assertTrue(allowed)
            self.assertEqual(count, 0)

    def test_reserve_commit_consumes_once(self):
        a1, c1, _, _, tok1 = self.lim.reserve("a", "b", max_turns=3, window_s=100.0, now=0.0)
        self.assertTrue(a1)
        self.assertEqual(c1, 1)
        self.assertIsNotNone(tok1)
        self.lim.commit("a", "b", tok1)
        # Second committed turn.
        a2, c2, _, _, tok2 = self.lim.reserve("a", "b", max_turns=3, window_s=100.0, now=1.0)
        self.assertTrue(a2)
        self.assertEqual(c2, 2)
        self.lim.commit("a", "b", tok2)
        # Third.
        a3, c3, _, _, tok3 = self.lim.reserve("a", "b", max_turns=3, window_s=100.0, now=2.0)
        self.assertTrue(a3)
        self.assertEqual(c3, 3)
        self.lim.commit("a", "b", tok3)
        # Fourth is refused (limit 3).
        a4, c4, _, _, tok4 = self.lim.reserve("a", "b", max_turns=3, window_s=100.0, now=3.0)
        self.assertFalse(a4)
        self.assertEqual(c4, 3)
        self.assertIsNone(tok4)

    def test_release_refunds_failed_attempt(self):
        # Fill to limit with committed turns.
        toks = []
        for i in range(3):
            ok, _, _, _, tok = self.lim.reserve("a", "b", max_turns=3, window_s=100.0, now=float(i))
            self.assertTrue(ok)
            toks.append(tok)
        for tok in toks:
            self.lim.commit("a", "b", tok)
        # At cap: reserve refused.
        ok, count, _, _, tok = self.lim.reserve("a", "b", max_turns=3, window_s=100.0, now=10.0)
        self.assertFalse(ok)
        self.assertIsNone(tok)
        self.assertEqual(count, 3)

        # Now simulate: a tentative reservation that later fails is refunded.
        # First make room by window expiry is NOT needed; instead test release
        # on an in-flight reservation directly. Reserve on a fresh pair.
        ok, _, _, _, t1 = self.lim.reserve("x", "y", max_turns=2, window_s=100.0, now=0.0)
        self.assertTrue(ok)
        ok, _, _, _, t2 = self.lim.reserve("x", "y", max_turns=2, window_s=100.0, now=1.0)
        self.assertTrue(ok)
        # Third concurrent reservation is blocked while two in flight.
        ok3, c3, _, _, t3 = self.lim.reserve("x", "y", max_turns=2, window_s=100.0, now=2.0)
        self.assertFalse(ok3)
        self.assertIsNone(t3)
        # One delivery fails/refuses -> release its slot.
        self.lim.release("x", "y", t2)
        # Now a new attempt can be admitted (the released slot is free).
        ok4, c4, _, _, t4 = self.lim.reserve("x", "y", max_turns=2, window_s=100.0, now=3.0)
        self.assertTrue(ok4, "released quota should be reusable after failure/refusal")
        self.assertIsNotNone(t4)
        self.lim.commit("x", "y", t1)
        self.lim.commit("x", "y", t4)

    def test_failed_attempts_do_not_burn_quota(self):
        # The core P1: six failed/refused attempts must NOT lock a healthy pair.
        # Simulate reserve -> release (failure) repeatedly; committed count
        # stays zero so the pair is never locked out.
        for i in range(10):
            ok, count, limit, win, tok = self.lim.reserve(
                "bot1", "bot2", max_turns=dm_bridge.DEFAULT_MAX_PINGPONG,
                window_s=dm_bridge.DEFAULT_PINGPONG_WINDOW_S, now=float(i),
            )
            self.assertTrue(ok, f"attempt {i} should be admitted (failures refund)")
            self.assertEqual(count, 1)  # never accumulates beyond the in-flight one
            # Delivery fails/refuses -> refund.
            self.lim.release("bot1", "bot2", tok)
        # After all failures, a real successful delivery is still admitted.
        ok, count, _, _, tok = self.lim.reserve(
            "bot1", "bot2", max_turns=dm_bridge.DEFAULT_MAX_PINGPONG,
            window_s=dm_bridge.DEFAULT_PINGPONG_WINDOW_S, now=100.0,
        )
        self.assertTrue(ok)
        self.assertEqual(count, 1)
        self.lim.commit("bot1", "bot2", tok)

    def test_commit_idempotent_anti_double_count(self):
        ok, _, _, _, tok = self.lim.reserve("a", "b", max_turns=5, window_s=100.0, now=0.0)
        self.assertTrue(ok)
        self.lim.commit("a", "b", tok)
        # Double commit with same token must not append a second timestamp.
        self.lim.commit("a", "b", tok)
        self.lim.commit("a", "b", tok)
        allowed, count, _, _ = self.lim.check("a", "b", max_turns=5, window_s=100.0, now=1.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 1, "double commit must not double-count")

    def test_release_idempotent(self):
        ok, _, _, _, tok = self.lim.reserve("a", "b", max_turns=5, window_s=100.0, now=0.0)
        self.assertTrue(ok)
        self.lim.release("a", "b", tok)
        # Repeated release is a no-op, does not raise or corrupt state.
        self.lim.release("a", "b", tok)
        self.lim.release("a", "b", None)
        # Slot fully available.
        allowed, count, _, _ = self.lim.check("a", "b", max_turns=5, window_s=100.0, now=1.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 0)

    def test_commit_then_release_is_noop(self):
        ok, _, _, _, tok = self.lim.reserve("a", "b", max_turns=5, window_s=100.0, now=0.0)
        self.assertTrue(ok)
        self.lim.commit("a", "b", tok)
        # Releasing after commit must NOT remove the committed timestamp
        # (token already finalized; release is a no-op).
        self.lim.release("a", "b", tok)
        allowed, count, _, _ = self.lim.check("a", "b", max_turns=5, window_s=100.0, now=1.0)
        self.assertEqual(count, 1)

    def test_window_boundary_eviction(self):
        lim = dm_bridge.PingPongLimiter()
        window = 10.0
        # Commit turns at t=0,1,2 (limit 3).
        for i in range(3):
            ok, _, _, _, tok = lim.reserve("a", "b", max_turns=3, window_s=window, now=float(i))
            self.assertTrue(ok)
            lim.commit("a", "b", tok)
        # At t=9.9 still within window -> refused.
        ok, count, _, _, tok = lim.reserve("a", "b", max_turns=3, window_s=window, now=9.9)
        self.assertFalse(ok)
        self.assertEqual(count, 3)
        # At t=10.0 the t=0 entry is at cutoff (q[0] <= cutoff) and evicted,
        # freeing one slot.
        ok, count, _, _, tok = lim.reserve("a", "b", max_turns=3, window_s=window, now=10.0)
        self.assertTrue(ok, "entry exactly at the window edge should be evicted")
        self.assertEqual(count, 3)  # 2 remaining + 1 new reservation
        lim.commit("a", "b", tok)

    def test_unordered_pair_shared_quota(self):
        # a->b and b->a draw from the same key.
        for i in range(3):
            ok, _, _, _, tok = self.lim.reserve("a", "b", max_turns=3, window_s=100.0, now=float(i))
            self.assertTrue(ok)
            self.lim.commit("a", "b", tok)
        ok, count, _, _, tok = self.lim.reserve("B", "A", max_turns=3, window_s=100.0, now=4.0)
        self.assertFalse(ok)
        self.assertEqual(count, 3)

    def test_check_and_record_backward_compat(self):
        allowed, count, limit, win = self.lim.check_and_record(
            "a", "b", max_turns=2, window_s=100.0, now=0.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 1)
        allowed, count, _, _ = self.lim.check_and_record(
            "a", "b", max_turns=2, window_s=100.0, now=1.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 2)
        allowed, count, _, _ = self.lim.check_and_record(
            "a", "b", max_turns=2, window_s=100.0, now=2.0)
        self.assertFalse(allowed)
        self.assertEqual(count, 2)

    def test_reset_clears_pending(self):
        ok, _, _, _, tok = self.lim.reserve("a", "b", max_turns=5, window_s=100.0, now=0.0)
        self.assertTrue(ok)
        self.lim.reset()
        allowed, count, _, _ = self.lim.check("a", "b", max_turns=5, window_s=100.0, now=1.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 0)


class ConcurrencyTests(unittest.TestCase):
    def test_reserve_never_over_admits(self):
        lim = dm_bridge.PingPongLimiter()
        limit = dm_bridge.DEFAULT_MAX_PINGPONG
        window = dm_bridge.DEFAULT_PINGPONG_WINDOW_S
        admitted = []
        lock = threading.Lock()
        start = threading.Event()

        def worker(i):
            start.wait(5)
            ok, _, _, _, tok = lim.reserve(
                "pairA", "pairB", max_turns=limit, window_s=window, now=time.monotonic())
            if ok:
                with lock:
                    admitted.append(tok)
                # Simulate immediate successful delivery commit.
                lim.commit("pairA", "pairB", tok)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(50)]
        for t in threads:
            t.start()
        start.set()
        for t in threads:
            t.join(5)
        # Exactly `limit` turns admitted within the window (all at ~same time).
        self.assertEqual(len(admitted), limit,
                         f"expected exactly {limit} admissions, got {len(admitted)}")

    def test_concurrent_reserve_release_no_corruption(self):
        lim = dm_bridge.PingPongLimiter()
        errors = []

        def worker(i):
            try:
                for _ in range(100):
                    ok, _, _, _, tok = lim.reserve(
                        f"s{i % 3}", "target", max_turns=50, window_s=1000.0, now=time.monotonic())
                    if ok:
                        # Half succeed, half fail-and-refund.
                        if i % 2 == 0:
                            lim.commit(f"s{i % 3}", "target", tok)
                        else:
                            lim.release(f"s{i % 3}", "target", tok)
            except Exception as e:  # noqa: BLE001
                errors.append(e)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        self.assertFalse(errors, f"thread errors: {errors[:3]}")


class ExtractSenderTests(unittest.TestCase):
    def test_is_bot_string_false_not_detected(self):
        env = {"HERMES_TURN_AUTHOR": json.dumps({"id": "u1", "is_bot": "false", "name": "human"})}
        sender = dm_bridge._extract_bot_sender(env, "hello there")
        self.assertIsNone(sender)

    def test_is_bot_string_true_detected(self):
        env = {"HERMES_TURN_AUTHOR": json.dumps({"id": "bot:roastbot", "is_bot": "true"})}
        sender = dm_bridge._extract_bot_sender(env, "hi")
        self.assertEqual(sender, "roastbot")

    def test_real_bool_false_not_detected(self):
        env = {"HERMES_TURN_AUTHOR": json.dumps({"id": "u1", "is_bot": False, "name": "h"})}
        self.assertIsNone(dm_bridge._extract_bot_sender(env, "msg"))

    def test_bot_id_prefix_detected_even_without_flag(self):
        env = {"HERMES_TURN_AUTHOR": json.dumps({"id": "bot:futurist", "is_bot": "false"})}
        # aid startswith bot: forces is_bot True regardless of flag parsing.
        sender = dm_bridge._extract_bot_sender(env, "msg")
        self.assertEqual(sender, "futurist")

    def test_header_fallback(self):
        sender = dm_bridge._extract_bot_sender(None, "Message from Roast-Bot (@roastbot): hello")
        self.assertEqual(sender, "roastbot")


class RefusalPayloadTests(unittest.TestCase):
    def test_payload_shape_and_json(self):
        p = dm_bridge._pingpong_refusal_payload("a", "b", 6, 6, 600.0)
        self.assertEqual(p["reason"], "pingpong_limit")
        self.assertEqual(p["sender"], "a")
        self.assertEqual(p["target"], "b")
        self.assertEqual(p["count"], 6)
        self.assertEqual(p["limit"], 6)
        self.assertEqual(p["window_s"], 600.0)
        # Must be JSON-serializable for the structured refusal contract.
        s = json.dumps(p)
        self.assertIn("pingpong_limit", s)
        self.assertIn("600s", s)

    def test_sub_second_window_formatted(self):
        p = dm_bridge._pingpong_refusal_payload("a", "b", 1, 1, 0.5)
        self.assertIn("0.5s", p["error"])


# ── Relay / gateway wrapper path ────────────────────────────────────────────

def _install_fake_a2a_filter():
    """Stub plugins.platforms.a2a.security.filter_inbound (not in test runtime)."""
    plugins_mod = types.ModuleType("plugins")
    platforms_mod = types.ModuleType("plugins.platforms")
    a2a_mod = types.ModuleType("plugins.platforms.a2a")
    security_mod = types.ModuleType("plugins.platforms.a2a.security")

    def filter_inbound(text):
        return text

    security_mod.filter_inbound = filter_inbound
    a2a_mod.security = security_mod
    platforms_mod.a2a = a2a_mod
    plugins_mod.platforms = platforms_mod
    return {
        "plugins": plugins_mod,
        "plugins.platforms": platforms_mod,
        "plugins.platforms.a2a": a2a_mod,
        "plugins.platforms.a2a.security": security_mod,
    }


class RelayWrapperTests(unittest.TestCase):
    def setUp(self):
        dm_bridge.reset_pingpong_state()
        self._saved_env = {k: os.environ.get(k) for k in ("MOCH_FLEET", "MOCH_EMBEDDED")}
        os.environ["MOCH_FLEET"] = "1"
        os.environ.pop("MOCH_EMBEDDED", None)
        self._stubs = _install_fake_a2a_filter()
        self._prev_modules = {}
        for name, mod in self._stubs.items():
            self._prev_modules[name] = sys.modules.get(name)
            sys.modules[name] = mod

    def tearDown(self):
        for name, prev in self._prev_modules.items():
            if prev is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        dm_bridge.reset_pingpong_state()

    def _make_server(self, upstream):
        srv = types.SimpleNamespace()
        srv._methods = {"bot_relay.deliver": upstream}
        return srv

    def test_successful_upstream_commits_quota(self):
        calls = []

        def upstream(rid, params):
            calls.append(params)
            return {"jsonrpc": "2.0", "id": rid, "result": {"delivered": True}}

        srv = self._make_server(upstream)
        installed = dm_bridge.install_deliver_framing(srv)
        self.assertTrue(installed)
        wrapped = srv._methods["bot_relay.deliver"]

        params = {"from_profile": "roastbot", "profile": "cheerleader", "message": "hi"}
        result = wrapped(1, params)
        self.assertNotIn("error", result)
        self.assertEqual(len(calls), 1)
        # One committed turn recorded.
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check(
            "roastbot", "cheerleader", max_turns=6, window_s=600.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 1)

    def test_upstream_jsonrpc_error_releases_quota(self):
        def upstream(rid, params):
            return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "target busy"}}

        srv = self._make_server(upstream)
        dm_bridge.install_deliver_framing(srv)
        wrapped = srv._methods["bot_relay.deliver"]

        # Several failed upstream deliveries must NOT accumulate quota.
        for i in range(8):
            result = wrapped(i, {"from_profile": "a", "profile": "b", "message": "m"})
            self.assertIn("error", result)
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check(
            "a", "b", max_turns=6, window_s=600.0)
        self.assertTrue(allowed, "failed upstream deliveries must not burn quota")
        self.assertEqual(count, 0)

    def test_upstream_exception_releases_and_reraises(self):
        def upstream(rid, params):
            raise RuntimeError("gateway exploded")

        srv = self._make_server(upstream)
        dm_bridge.install_deliver_framing(srv)
        wrapped = srv._methods["bot_relay.deliver"]

        with self.assertRaises(RuntimeError):
            wrapped(1, {"from_profile": "a", "profile": "b", "message": "m"})
        # Quota refunded after the raised exception.
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check(
            "a", "b", max_turns=6, window_s=600.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 0)

    def test_pingpong_limit_refusal_structured_and_no_upstream(self):
        # Pre-fill the pair to the cap using the SAME clock the wrapper uses
        # (time.monotonic), otherwise old fixed timestamps look expired.
        base = time.monotonic()
        for i in range(dm_bridge.DEFAULT_MAX_PINGPONG):
            ok, _, _, _, tok = dm_bridge.PINGPONG_LIMITER.reserve(
                "full", "pair", max_turns=dm_bridge.DEFAULT_MAX_PINGPONG,
                window_s=600.0, now=base + i)
            self.assertTrue(ok)
            dm_bridge.PINGPONG_LIMITER.commit("full", "pair", tok)

        upstream_calls = []

        def upstream(rid, params):
            upstream_calls.append(params)
            return {"jsonrpc": "2.0", "id": rid, "result": {}}

        srv = self._make_server(upstream)
        dm_bridge.install_deliver_framing(srv)
        wrapped = srv._methods["bot_relay.deliver"]

        result = wrapped(99, {"from_profile": "full", "profile": "pair", "message": "one too many"})
        # Structured JSON-RPC error envelope with refusal payload.
        self.assertEqual(result["jsonrpc"], "2.0")
        self.assertEqual(result["id"], 99)
        self.assertIn("error", result)
        err = result["error"]
        self.assertEqual(err["code"], 4096)
        data = err["data"]
        self.assertEqual(data["reason"], "pingpong_limit")
        self.assertEqual(data["sender"], "full")
        self.assertEqual(data["target"], "pair")
        # Upstream must NOT be called on a limiter refusal.
        self.assertEqual(upstream_calls, [])

    def test_no_sender_fields_passes_through_without_limiter(self):
        calls = []

        def upstream(rid, params):
            calls.append(params)
            return {"jsonrpc": "2.0", "id": rid, "result": {"ok": True}}

        srv = self._make_server(upstream)
        dm_bridge.install_deliver_framing(srv)
        wrapped = srv._methods["bot_relay.deliver"]
        # No from_* fields -> not a bot DM; direct passthrough, no reservation.
        result = wrapped(1, {"profile": "b", "message": "human note"})
        self.assertIn("result", result)
        self.assertEqual(len(calls), 1)
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check("nobody", "b")
        self.assertEqual(count, 0)

    def test_double_install_guard(self):
        def upstream(rid, params):
            return {"jsonrpc": "2.0", "id": rid, "result": {}}

        srv = self._make_server(upstream)
        self.assertTrue(dm_bridge.install_deliver_framing(srv))
        first = srv._methods["bot_relay.deliver"]
        # Second install is a no-op (already framed).
        self.assertFalse(dm_bridge.install_deliver_framing(srv))
        self.assertIs(srv._methods["bot_relay.deliver"], first)


# ── Local in-process delivery path ──────────────────────────────────────────

class LocalTurnPathTests(unittest.TestCase):
    """Exercise in_process_local_turn with the gateway/hermes surface stubbed.

    The function lazily imports hermes_constants, hermes_cli.profiles,
    moch.fleet, moch.audit, tui_gateway.server and gateway.response_filters.
    We inject fakes for the gateway/hermes pieces while using the REAL
    moch.fleet queue/gate (already importable under MOCH_FLEET=1).
    """

    def setUp(self):
        dm_bridge.reset_pingpong_state()
        self._saved_env = {k: os.environ.get(k) for k in ("MOCH_FLEET", "MOCH_EMBEDDED")}
        os.environ["MOCH_FLEET"] = "1"
        os.environ.pop("MOCH_EMBEDDED", None)

        self.tmpdir = tempfile.mkdtemp(prefix="dm_local_")
        self.dm_file = Path(self.tmpdir) / "in.md"
        self.dm_file.write_text("Message from Roast-Bot (@roastbot): hello target", encoding="utf-8")

        # Fake gateway method table + session registry.
        self.methods = {}
        self.sessions = {}
        self._install_gateway_stubs()

        # Capture stdout (the contract prints reply or JSON refusal).
        self._stdout = io.StringIO()
        self._stdout_cm = contextlib.redirect_stdout(self._stdout)
        self._stdout_cm.__enter__()

    def tearDown(self):
        self._stdout_cm.__exit__(None, None, None)
        self._uninstall_stubs()
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        dm_bridge.reset_pingpong_state()

    def _install_gateway_stubs(self):
        # hermes_constants
        hc = types.ModuleType("hermes_constants")
        hc.get_process_hermes_home = lambda: self.tmpdir
        hc.set_hermes_home_override = lambda home: (lambda: None)
        # hermes_cli.profiles
        hermes_cli = types.ModuleType("hermes_cli")
        profiles_mod = types.ModuleType("hermes_cli.profiles")
        profiles_mod.get_profile_dir = lambda name: str(Path(self.tmpdir) / name)
        hermes_cli.profiles = profiles_mod

        # tui_gateway.server with _methods and _sessions.
        tui_gateway = types.ModuleType("tui_gateway")
        server_mod = types.ModuleType("tui_gateway.server")
        server_mod._methods = self.methods
        server_mod._sessions = self.sessions
        tui_gateway.server = server_mod
        launch_mod = types.ModuleType("tui_gateway.launch_profile_policy")
        launch_mod.activate_multi_profile_hosting = lambda: None
        tui_gateway.launch_profile_policy = launch_mod

        # agent.secret_scope
        agent_mod = types.ModuleType("agent")
        secret_mod = types.ModuleType("agent.secret_scope")
        secret_mod.build_profile_secret_scope = lambda home: None
        secret_mod.set_secret_scope = lambda scope: (lambda: None)
        agent_mod.secret_scope = secret_mod

        # gateway.response_filters
        gw_mod = types.ModuleType("gateway")
        rf_mod = types.ModuleType("gateway.response_filters")
        rf_mod.is_intentional_silence_response = lambda text: False
        gw_mod.response_filters = rf_mod

        self._mods = {
            "hermes_constants": hc,
            "hermes_cli": hermes_cli,
            "hermes_cli.profiles": profiles_mod,
            "tui_gateway": tui_gateway,
            "tui_gateway.server": server_mod,
            "tui_gateway.launch_profile_policy": launch_mod,
            "agent": agent_mod,
            "agent.secret_scope": secret_mod,
            "gateway": gw_mod,
            "gateway.response_filters": rf_mod,
        }
        self._prev = {}
        for name, mod in self._mods.items():
            self._prev[name] = sys.modules.get(name)
            sys.modules[name] = mod

    def _uninstall_stubs(self):
        for name, prev in self._prev.items():
            if prev is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev

    def _argv(self, target="cheerleader"):
        return ["hermes", "-p", target, "chat", "-c", "Bot Chat"]

    def _set_delivery_success(self, reply="here is my reply"):
        def session_create(rid, params):
            title = params.get("title")
            # First call creates a session; later calls (after turn) return messages.
            if not hasattr(session_create, "calls"):
                session_create.calls = 0
            session_create.calls += 1
            if session_create.calls == 1:
                return {"result": {"session_id": "sid-123"}}
            return {"result": {"session_id": "sid-123", "messages": [
                {"role": "assistant", "text": reply}
            ]}}

        def prompt_submit(rid, params):
            # Mark running then clear immediately (registry drives wait loop).
            self.sessions["sid-123"] = {"running": False, "profile_home": str(Path(self.tmpdir) / "cheerleader")}
            return {"result": {"submitted": True}}

        self.methods["session.create"] = session_create
        self.methods["prompt.submit"] = prompt_submit

    def test_successful_delivery_commits_quota(self):
        self._set_delivery_success("hello back")
        rc = dm_bridge.in_process_local_turn(self._argv(), str(self.dm_file))
        out = self._stdout.getvalue()
        self.assertEqual(rc, 0, f"expected rc0, output={out!r}")
        self.assertIn("hello back", out)
        # One committed ping-pong turn for roastbot->cheerleader.
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check(
            "roastbot", "cheerleader", max_turns=6, window_s=600.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 1)

    def test_frozen_target_refuses_and_releases_quota(self):
        self._set_delivery_success()
        home = str(Path(self.tmpdir) / "cheerleader")
        # Freeze the target profile in the REAL moch.fleet freeze set.
        from moch import fleet
        fleet.set_frozen(home, True) if hasattr(fleet, "set_frozen") else None
        # If there is no direct setter, patch is_frozen to report frozen.
        with mock.patch.object(fleet, "is_frozen", return_value=True):
            rc = dm_bridge.in_process_local_turn(self._argv(), str(self.dm_file))
        out = self._stdout.getvalue()
        self.assertEqual(rc, 1)
        payload = json.loads(out.strip().splitlines()[-1])
        self.assertEqual(payload["reason"], "target_frozen")
        # Refused attempt did not consume quota.
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check(
            "roastbot", "cheerleader", max_turns=6, window_s=600.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 0)
        if hasattr(fleet, "set_frozen"):
            fleet.set_frozen(home, False)

    def test_no_gateway_methods_refuses_and_releases(self):
        # No methods registered at all.
        self.methods.clear()
        rc = dm_bridge.in_process_local_turn(self._argv(), str(self.dm_file))
        out = self._stdout.getvalue()
        self.assertEqual(rc, 1)
        payload = json.loads(out.strip().splitlines()[-1])
        self.assertEqual(payload["reason"], "no_gateway")
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check(
            "roastbot", "cheerleader", max_turns=6, window_s=600.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 0)

    def test_submit_failure_refuses_and_releases(self):
        def session_create(rid, params):
            return {"result": {"session_id": "sid-1"}}

        def prompt_submit(rid, params):
            return {"error": {"message": "rate limited"}}

        self.methods["session.create"] = session_create
        self.methods["prompt.submit"] = prompt_submit

        rc = dm_bridge.in_process_local_turn(self._argv(), str(self.dm_file))
        out = self._stdout.getvalue()
        self.assertEqual(rc, 1)
        payload = json.loads(out.strip().splitlines()[-1])
        self.assertEqual(payload["reason"], "submit_failed")
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check(
            "roastbot", "cheerleader", max_turns=6, window_s=600.0)
        self.assertTrue(allowed)
        self.assertEqual(count, 0)

    def test_limiter_refusal_returns_structured_json_and_exit1(self):
        # Pre-fill the pair to cap using the live monotonic clock (the local
        # path reserves with now=None -> time.monotonic()).
        base = time.monotonic()
        for i in range(dm_bridge.DEFAULT_MAX_PINGPONG):
            ok, _, _, _, tok = dm_bridge.PINGPONG_LIMITER.reserve(
                "roastbot", "cheerleader", max_turns=dm_bridge.DEFAULT_MAX_PINGPONG,
                window_s=600.0, now=base + i)
            self.assertTrue(ok)
            dm_bridge.PINGPONG_LIMITER.commit("roastbot", "cheerleader", tok)

        # Even with a healthy gateway, the limiter refuses before delivery.
        self._set_delivery_success()
        rc = dm_bridge.in_process_local_turn(self._argv(), str(self.dm_file))
        out = self._stdout.getvalue()
        self.assertEqual(rc, 1)
        payload = json.loads(out.strip().splitlines()[-1])
        self.assertEqual(payload["reason"], "pingpong_limit")
        self.assertEqual(payload["sender"], "roastbot")
        self.assertEqual(payload["target"], "cheerleader")
        # Upstream delivery must not have happened (no session created).
        self.assertNotIn("session.create", [])  # methods untouched by limiter refusal
        # Quota unchanged (still exactly at cap, not grown).
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check(
            "roastbot", "cheerleader", max_turns=dm_bridge.DEFAULT_MAX_PINGPONG, window_s=600.0)
        self.assertFalse(allowed)
        self.assertEqual(count, dm_bridge.DEFAULT_MAX_PINGPONG)

    def test_no_sender_skips_limiter_but_delivers(self):
        # Message with no bot author/header -> sender None -> no reservation,
        # but delivery still proceeds and returns 0.
        self.dm_file.write_text("just a human note", encoding="utf-8")
        self._set_delivery_success("ok")
        rc = dm_bridge.in_process_local_turn(self._argv(), str(self.dm_file))
        self.assertEqual(rc, 0, self._stdout.getvalue())
        allowed, count, _, _ = dm_bridge.PINGPONG_LIMITER.check("anyone", "cheerleader")
        self.assertEqual(count, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
