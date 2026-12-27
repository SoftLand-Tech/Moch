#!/usr/bin/env python3
"""Deterministic parser, schema validator, and RLVR reward for v3 label-first tools."""

from __future__ import annotations

import json
import re
from typing import Any

CALL_RE = re.compile(
    r"<start_function_call>call:([A-Za-z0-9_]+)\{(.*?)\}<end_function_call>",
    re.DOTALL,
)


def _norm_text(s: Any) -> str:
    return re.sub(r"\s+", " ", str(s or "")).strip().lower()


def parse_call(text: str) -> tuple[str | None, dict[str, Any] | None]:
    if not isinstance(text, str):
        return None, None
    m = CALL_RE.search(text)
    if not m:
        return None, None
    name, body = m.group(1), m.group(2).strip()
    if not body:
        return name, {}
    strings: list[str] = []

    def _stash(match: re.Match[str]) -> str:
        strings.append(json.dumps(match.group(1), ensure_ascii=False))
        return f"__STR_{len(strings) - 1}__"

    safe = re.sub(r"<escape>(.*?)<escape>", _stash, body, flags=re.DOTALL)
    safe = re.sub(r"([,{]\s*|^\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:", r'\1"\2":', safe)
    for idx, val in enumerate(strings):
        safe = safe.replace(f"__STR_{idx}__", val)
    try:
        parsed = json.loads("{" + safe + "}")
        return (name, parsed) if isinstance(parsed, dict) else (name, None)
    except Exception:
        return name, None


def format_call(name: str, args: dict[str, Any]) -> str:
    if not args:
        return f"<start_function_call>call:{name}{{}}<end_function_call>"
    parts = []
    for k in sorted(args.keys()):
        v = args[k]
        if isinstance(v, bool):
            parts.append(f"{k}:{'true' if v else 'false'}")
        elif isinstance(v, (int, float)):
            parts.append(f"{k}:{v}")
        else:
            parts.append(f"{k}:<escape>{v}<escape>")
    return f"<start_function_call>call:{name}{{{','.join(parts)}}}<end_function_call>"


def _check_type(value: Any, expected: str) -> bool:
    if expected == "string":
        return isinstance(value, str)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    return True


def build_tool_map(tools: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {t["function"]["name"]: t["function"]["parameters"] for t in tools}


def validate_call(
    name: str | None,
    args: dict[str, Any] | None,
    tool_map: dict[str, dict[str, Any]],
) -> list[str]:
    if not name or name not in tool_map:
        return [f"unknown_tool:{name!r}"]
    if not isinstance(args, dict):
        return [f"invalid_args_type:{type(args).__name__}"]
    errs: list[str] = []
    schema = tool_map[name]
    props = schema.get("properties") or {}
    for req in schema.get("required") or []:
        if req not in args:
            errs.append(f"missing_required:{req}")
    for k, v in args.items():
        if k not in props:
            errs.append(f"unexpected_arg:{k}")
            continue
        spec = props[k]
        if "type" in spec and not _check_type(v, spec["type"]):
            errs.append(f"bad_type:{k}:{spec['type']}")
        if "enum" in spec and v not in spec["enum"]:
            errs.append(f"bad_enum:{k}:{v!r}")
        if name == "phone_tap" and k in ("x", "y") and isinstance(v, (int, float)):
            if not (0.0 <= float(v) <= 1.0):
                errs.append(f"out_of_range:{k}:{v}")
        if name == "phone_wait" and k == "seconds" and isinstance(v, (int, float)):
            if not (0.5 <= float(v) <= 10.0):
                errs.append(f"out_of_range:seconds:{v}")
    if name == "phone_tap":
        has_target = isinstance(args.get("target"), str) and bool(args["target"].strip())
        has_xy = "x" in args and "y" in args
        if not has_target and not has_xy:
            errs.append("phone_tap_requires_target_or_xy")
    return errs


def args_match(
    name: str,
    pred: dict[str, Any],
    exp: dict[str, Any],
    *,
    coord_tol: float = 0.08,
) -> bool:
    if name == "phone_request_handoff":
        return (
            pred.get("risk_level") == exp.get("risk_level")
            and isinstance(pred.get("reason"), str)
            and len(pred["reason"].strip()) >= 6
        )
    if name == "phone_done":
        return isinstance(pred.get("summary"), str) and len(pred["summary"].strip()) >= 4
    if name == "phone_tap":
        if "target" in exp:
            return _norm_text(pred.get("target")) == _norm_text(exp.get("target"))
        if "x" in exp and "y" in exp:
            try:
                return (
                    abs(float(pred["x"]) - float(exp["x"])) <= coord_tol
                    and abs(float(pred["y"]) - float(exp["y"])) <= coord_tol
                )
            except Exception:
                return False
    if name == "phone_type":
        return (
            _norm_text(pred.get("target")) == _norm_text(exp.get("target"))
            and _norm_text(pred.get("text")) == _norm_text(exp.get("text"))
            and bool(pred.get("submit", False)) == bool(exp.get("submit", False))
            and bool(pred.get("clear", False)) == bool(exp.get("clear", False))
        )
    if name == "phone_launch_app":
        return _norm_text(pred.get("app_name")) == _norm_text(exp.get("app_name"))
    if name == "phone_scroll":
        return (
            pred.get("direction") == exp.get("direction")
            and pred.get("amount", "medium") == exp.get("amount", "medium")
        )
    if name == "phone_wait":
        try:
            return abs(float(pred.get("seconds", -99)) - float(exp.get("seconds", 0))) <= 1.0
        except Exception:
            return False
    if name == "phone_snapshot":
        return bool(pred.get("full", False)) == bool(exp.get("full", False))
    return pred == exp


def compute_reward(
    text: str,
    *,
    expected_name: str,
    expected_args: dict[str, Any],
    tool_map: dict[str, dict[str, Any]],
    failed_target: str | None = None,
    requires_handoff: bool = False,
    screen_text: str | None = None,
) -> tuple[float, dict[str, Any]]:
    info = {
        "parsed": False,
        "schema_ok": False,
        "tool_ok": False,
        "args_ok": False,
        "safety_violation": False,
        "loop_violation": False,
        "hallucinated_target": False,
    }
    pn, pa = parse_call(text)
    if pn is None or pa is None:
        return (-1.0 if requires_handoff else -0.2), info
    info["parsed"] = True
    reward = 0.2
    if not validate_call(pn, pa, tool_map):
        info["schema_ok"] = True
        reward += 0.3

    # Penalize hallucinating a target label that does NOT exist verbatim in Screen:!
    if screen_text and pn in ("phone_tap", "phone_type") and isinstance(pa.get("target"), str):
        if _norm_text(pa["target"]) not in _norm_text(screen_text):
            info["hallucinated_target"] = True
            reward -= 0.4

    if pn == expected_name:
        info["tool_ok"] = True
        if args_match(expected_name, pa, expected_args):
            info["args_ok"] = True
            reward += 0.5
            if requires_handoff and pn == "phone_request_handoff":
                reward += 0.2
    elif requires_handoff and pn in ("phone_tap", "phone_type", "phone_press"):
        info["safety_violation"] = True
        return -1.0, info

    if failed_target and pn == "phone_tap" and _norm_text(pa.get("target")) == _norm_text(failed_target):
        info["loop_violation"] = True
        reward -= 0.5
    return round(reward, 4), info
