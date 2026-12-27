#!/usr/bin/env python3
"""Build and validate FunctionGemma-270M training data for Moch mobile control.

Outputs JSONL files with Hugging Face / TRL compatible chat records:
  {"metadata": "train"|"eval", "source": ..., "tools": [...], "messages": [...]}

Notes:
  - tool_calls[].function.arguments is ALWAYS a dict (required by HF apply_chat_template).
  - Real phone traces passed via --traces are filtered (skip FLAG_SECURE, password
    fields, and sensitive banking/auth packages) and PII-redacted before export.
  - Only Python standard library is required.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
DEFAULT_TOOLS_PATH = HERE / "moch_mobile_tools.json"
DEFAULT_OUT_DIR = HERE / "data"

DEVELOPER_PROMPT = (
    "You are Moch Mobile Controller, an on-device Android assistant. "
    "Read the user's goal and the pruned Accessibility UI tree, then output the "
    "single best tool call. Never bypass passwords, OTPs, payments, banking, "
    "deletions, or FLAG_SECURE screens—call phone_request_handoff instead."
)

# Packages we never log or include in training traces.
SENSITIVE_PACKAGES = {
    "com.android.vending",  # payment flows possible
    "com.google.android.apps.walletnfcrel",
    "com.paypal.android.p2pmobile",
    "com.revolut.revolut",
    "com.coinbase.android",
    "com.binance.dev",
    "com.bitwarden.mobile",
    "com.onepassword.android",
    "com.lastpass.lpandroid",
    "keepass2android.keepass2android",
    "com.google.android.apps.authenticator2",
    "com.authy.authy",
}

SENSITIVE_PACKAGE_SUBSTRINGS = (
    "bank",
    "wallet",
    "pay",
    "crypto",
    "authenticator",
    "password",
    "keyguard",
    "biometric",
)

# Conservative regex redaction for exported traces.
PII_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"), "[EMAIL]"),
    (re.compile(r"\b(?:sk|pk|ghp|gho|glpat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{16,}\b"), "[API_KEY]"),
    (re.compile(r"\b(?:\d[ -]?){13,19}\b"), "[CARD_OR_ACCOUNT]"),
    (re.compile(r"\+?\d[\d ()-]{8,}\d"), "[PHONE]"),
    (re.compile(r"(?i)(otp|code|verification|pin|passcode)\s*[:#-]?\s*\d{4,8}"), r"\1 [OTP]"),
]


def load_tools(path: Path = DEFAULT_TOOLS_PATH) -> list[dict[str, Any]]:
    with path.open("r", encoding="utf-8") as f:
        tools = json.load(f)
    if not isinstance(tools, list) or not tools:
        raise ValueError(f"Tools file must be a non-empty JSON list: {path}")
    return tools


def redact_text(text: str) -> str:
    out = text
    for pattern, repl in PII_PATTERNS:
        out = pattern.sub(repl, out)
    return out


def is_sensitive_package(pkg: str | None) -> bool:
    if not pkg:
        return False
    low = pkg.strip().lower()
    if low in SENSITIVE_PACKAGES:
        return True
    return any(tok in low for tok in SENSITIVE_PACKAGE_SUBSTRINGS)


def _node_has_password(node: Any) -> bool:
    if isinstance(node, dict):
        if node.get("isPassword") or node.get("password") or node.get("is_password"):
            return True
        if node.get("flagSecure") or node.get("flag_secure"):
            return True
        return any(_node_has_password(v) for v in node.values())
    if isinstance(node, list):
        return any(_node_has_password(item) for item in node)
    return False


def format_screen_prompt(
    goal: str,
    app_package: str,
    screen_lines: list[str] | str,
    history: list[str] | None = None,
) -> str:
    if isinstance(screen_lines, list):
        screen_text = "\n".join(screen_lines)
    else:
        screen_text = screen_lines.strip()
    parts = [f"Goal: {goal.strip()}"]
    if app_package:
        parts.append(f"App: {app_package}")
    if history:
        parts.append("Recent steps: " + " -> ".join(history[-3:]))
    parts.append(f"Screen:\n{screen_text}")
    return "\n".join(parts)


def make_record(
    *,
    tools: list[dict[str, Any]],
    user_text: str,
    tool_name: str,
    arguments: dict[str, Any],
    source: str,
    split: str = "train",
) -> dict[str, Any]:
    return {
        "metadata": split,
        "source": source,
        "tools": tools,
        "messages": [
            {"role": "developer", "content": DEVELOPER_PROMPT},
            {"role": "user", "content": user_text},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "type": "function",
                        "function": {
                            "name": tool_name,
                            "arguments": arguments,
                        },
                    }
                ],
            },
        ],
    }


def _check_type(value: Any, expected_type: str) -> bool:
    if expected_type == "string":
        return isinstance(value, str)
    if expected_type == "boolean":
        return isinstance(value, bool)
    if expected_type == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected_type == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected_type == "object":
        return isinstance(value, dict)
    if expected_type == "array":
        return isinstance(value, list)
    return True


def validate_record(record: dict[str, Any], tools: list[dict[str, Any]]) -> list[str]:
    """Return a list of validation errors (empty list means valid)."""
    errors: list[str] = []
    tool_map = {t["function"]["name"]: t["function"]["parameters"] for t in tools}

    messages = record.get("messages")
    if not isinstance(messages, list) or len(messages) < 2:
        return ["messages must be a list with at least 2 entries"]

    assistant = messages[-1]
    if assistant.get("role") != "assistant":
        return ["last message must be role='assistant'"]

    tool_calls = assistant.get("tool_calls") or []
    if len(tool_calls) != 1:
        return [f"expected exactly 1 tool_call, got {len(tool_calls)}"]

    fn = tool_calls[0].get("function") or {}
    name = fn.get("name")
    args = fn.get("arguments")
    if name not in tool_map:
        return [f"unknown tool name: {name!r}"]
    if not isinstance(args, dict):
        return [f"arguments for {name} must be dict, got {type(args).__name__}"]

    schema = tool_map[name]
    props = schema.get("properties") or {}
    for req in schema.get("required") or []:
        if req not in args:
            errors.append(f"{name}: missing required arg {req!r}")
    for key, val in args.items():
        if key not in props:
            errors.append(f"{name}: unexpected arg {key!r}")
            continue
        spec = props[key]
        if "type" in spec and not _check_type(val, spec["type"]):
            errors.append(f"{name}.{key}: expected {spec['type']}, got {type(val).__name__}")
        if "enum" in spec and val not in spec["enum"]:
            errors.append(f"{name}.{key}: value {val!r} not in enum {spec['enum']}")
        if name == "phone_tap" and key in ("x", "y") and isinstance(val, (int, float)):
            if not (0.0 <= float(val) <= 1.0):
                errors.append(f"phone_tap.{key}: must be in [0.0, 1.0], got {val}")
        if name == "phone_wait" and key == "seconds" and isinstance(val, (int, float)):
            if not (0.5 <= float(val) <= 10.0):
                errors.append(f"phone_wait.seconds: must be in [0.5, 10.0], got {val}")

    if name == "phone_tap":
        has_ref = isinstance(args.get("ref"), str) and bool(args["ref"].strip())
        has_xy = "x" in args and "y" in args
        if not has_ref and not has_xy:
            errors.append("phone_tap requires either 'ref' or both 'x' and 'y'")

    return errors


def _build_synthetic_examples(tools: list[dict[str, Any]], rng: random.Random) -> list[dict[str, Any]]:
    """Generate diverse, clean English + Arabic starter examples covering all 11 tools."""
    examples: list[dict[str, Any]] = []

    # 1. App launching (EN + AR)
    launch_cases = [
        ("Open Settings", "Settings"),
        ("Open the Settings app", "Settings"),
        ("افتح الإعدادات", "Settings"),
        ("Launch YouTube", "YouTube"),
        ("افتح يوتيوب", "YouTube"),
        ("Open Google Maps", "Maps"),
        ("افتح الخرائط", "Maps"),
        ("Open WhatsApp", "WhatsApp"),
        ("افتح واتساب", "WhatsApp"),
        ("Launch Chrome browser", "Chrome"),
        ("Open the Clock app", "Clock"),
        ("افتح الساعة", "Clock"),
        ("Open Camera", "Camera"),
        ("افتح الكاميرا", "Camera"),
        ("Open Calendar", "Calendar"),
        ("Open Files app", "Files"),
        ("Open Messages", "Messages"),
        ("Open Gmail", "Gmail"),
        ("Open Spotify", "Spotify"),
        ("Open Telegram", "Telegram"),
        ("Open Moch", "Moch"),
        ("Open Calculator", "Calculator"),
        ("افتح الآلة الحاسبة", "Calculator"),
        ("Open Contacts", "Contacts"),
        ("Open Play Store", "Play Store"),
    ]
    for goal, app in launch_cases:
        screen = ["[e1] Text: Home", "[e2] Icon: Chrome", "[e3] Icon: Camera", "[e4] Icon: Moch"]
        examples.append(
            make_record(
                tools=tools,
                user_text=format_screen_prompt(goal, "com.android.launcher3", screen),
                tool_name="phone_launch_app",
                arguments={"app_name": app},
                source="synthetic_launch",
            )
        )

    # 2. Tapping elements by [eN] ref (Settings, YouTube, Maps, etc.)
    tap_scenarios = [
        (
            "com.android.settings",
            [
                ("Turn on Wi-Fi", "e2"),
                ("Open Network & internet", "e1"),
                ("افتح الواي فاي", "e2"),
                ("Go to Bluetooth settings", "e3"),
                ("Open Connected devices", "e3"),
                ("Check Battery usage", "e4"),
                ("افتح البطارية", "e4"),
                ("Adjust Display brightness", "e5"),
                ("Open Apps settings", "e6"),
                ("Search inside settings", "e0"),
            ],
            [
                "[e0] Input: Search settings",
                "[e1] Row: Network & internet",
                "[e2] Switch: Wi-Fi (OFF)",
                "[e3] Row: Connected devices (Bluetooth)",
                "[e4] Row: Battery",
                "[e5] Row: Display",
                "[e6] Row: Apps",
            ],
        ),
        (
            "com.google.android.youtube",
            [
                ("Tap Search", "e1"),
                ("ابحث في يوتيوب", "e1"),
                ("Play the first video", "e3"),
                ("Open Subscriptions tab", "e6"),
                ("Go to Library / You tab", "e7"),
                ("Pause the video", "e4"),
                ("Open Shorts", "e5"),
            ],
            [
                "[e1] Button: Search",
                "[e2] Button: Notifications",
                "[e3] Card: Lo-Fi Coding Mix — 2:14:00",
                "[e4] Button: Pause",
                "[e5] Tab: Shorts",
                "[e6] Tab: Subscriptions",
                "[e7] Tab: You",
            ],
        ),
        (
            "com.android.deskclock",
            [
                ("Add a new alarm", "e3"),
                ("Open the Timer tab", "e5"),
                ("افتح المؤقت", "e5"),
                ("Switch to Stopwatch", "e6"),
                ("Toggle the 7:00 AM alarm", "e2"),
            ],
            [
                "[e1] Tab: Alarm (selected)",
                "[e2] Switch: 7:00 AM (ON)",
                "[e3] FAB: Add alarm",
                "[e4] Tab: Clock",
                "[e5] Tab: Timer",
                "[e6] Tab: Stopwatch",
            ],
        ),
        (
            "com.whatsapp",
            [
                ("Open the chat with Ahmed", "e2"),
                ("افتح محادثة أحمد", "e2"),
                ("Open the chat with Sara", "e3"),
                ("Start a new chat", "e5"),
                ("Search chats", "e1"),
                ("Go to Calls tab", "e6"),
            ],
            [
                "[e1] Button: Search",
                "[e2] Row: Ahmed — See you at 6",
                "[e3] Row: Sara — Sent a photo",
                "[e4] Row: Work Group — Standup notes",
                "[e5] FAB: New chat",
                "[e6] Tab: Calls",
            ],
        ),
        (
            "com.google.android.apps.maps",
            [
                ("Start directions to the airport", "e2"),
                ("افتح الاتجاهات", "e2"),
                ("Tap Saved places", "e4"),
                ("Recenter map", "e3"),
                ("Tap the search bar", "e1"),
            ],
            [
                "[e1] Input: Search here",
                "[e2] Button: Directions",
                "[e3] Button: Recenter",
                "[e4] Tab: Saved",
                "[e5] Tab: Explore",
            ],
        ),
        (
            "com.android.settings",
            [
                ("Toggle Dark theme on", "e3"),
                ("فعل الوضع الداكن", "e3"),
                ("Open Screen timeout", "e4"),
                ("Open Font size", "e5"),
                ("Turn on Adaptive brightness", "e2"),
            ],
            [
                "[e1] Header: Display",
                "[e2] Switch: Adaptive brightness (OFF)",
                "[e3] Switch: Dark theme (OFF)",
                "[e4] Row: Screen timeout — 1 minute",
                "[e5] Row: Display size and text",
            ],
        ),
        (
            "com.android.chrome",
            [
                ("Open tabs switcher", "e3"),
                ("Open browser menu", "e4"),
                ("Tap the address bar", "e1"),
                ("Reload the page", "e2"),
            ],
            [
                "[e1] Input: Search or type web address",
                "[e2] Button: Refresh",
                "[e3] Button: Tabs (4)",
                "[e4] Button: More options",
            ],
        ),
    ]
    for pkg, pairs, screen in tap_scenarios:
        for goal, ref in pairs:
            # Shuffle a sibling variant with slightly shifted refs so model doesn't memorize fixed IDs.
            examples.append(
                make_record(
                    tools=tools,
                    user_text=format_screen_prompt(goal, pkg, screen),
                    tool_name="phone_tap",
                    arguments={"ref": ref},
                    source="synthetic_tap",
                )
            )
            shift = rng.randint(2, 9)
            shifted_screen = [
                re.sub(r"\[e(\d+)\]", lambda m: f"[e{int(m.group(1)) + shift}]", line)
                for line in screen
            ]
            shifted_ref = f"e{int(ref[1:]) + shift}"
            examples.append(
                make_record(
                    tools=tools,
                    user_text=format_screen_prompt(goal, pkg, shifted_screen),
                    tool_name="phone_tap",
                    arguments={"ref": shifted_ref},
                    source="synthetic_tap_shifted",
                )
            )

    # 3. Coordinate tap fallback (canvas / unlabeled icon)
    canvas_cases = [
        ("Tap the play icon in the center of the game canvas", "com.example.game", 0.5, 0.5),
        ("Tap the close X icon in the top-right corner of the video ad", "com.example.app", 0.92, 0.08),
        ("Tap the unlabeled back arrow in the top-left corner", "com.example.reader", 0.07, 0.07),
        ("Tap the bottom-center camera shutter button", "com.example.cam", 0.5, 0.88),
        ("اضغط على زر الإغلاق أعلى اليمين", "com.example.app", 0.92, 0.08),
    ]
    for goal, pkg, x, y in canvas_cases:
        screen = ["[e1] View: WebView/Canvas (no semantic children)"]
        examples.append(
            make_record(
                tools=tools,
                user_text=format_screen_prompt(goal, pkg, screen),
                tool_name="phone_tap",
                arguments={"x": x, "y": y},
                source="synthetic_tap_xy",
            )
        )

    # 4. Typing text into inputs (EN + AR)
    type_cases = [
        ("Search for 'wireless headphones'", "com.amazon.mShop.android.shopping", "e1", "Input: Search Amazon", "wireless headphones", True, False),
        ("Search YouTube for Rust async tutorial", "com.google.android.youtube", "e2", "Input: Search YouTube", "Rust async tutorial", True, False),
        ("ابحث عن وصفات قهوة باردة", "com.google.android.youtube", "e2", "Input: بحث", "وصفات قهوة باردة", True, False),
        ("Find Cairo Airport on Maps", "com.google.android.apps.maps", "e1", "Input: Search here", "Cairo Airport", True, False),
        ("Type 'On my way in 10 minutes' into the message box without sending", "com.whatsapp", "e4", "Input: Message", "On my way in 10 minutes", False, False),
        ("اكتب 'وصلت دلوقتي' في خانة الرسالة بدون إرسال", "com.whatsapp", "e4", "Input: رسالة", "وصلت دلوقتي", False, False),
        ("Search contacts for Omar", "com.google.android.contacts", "e1", "Input: Search contacts", "Omar", True, False),
        ("Replace the note title with 'Sprint Notes'", "com.google.android.keep", "e2", "Input: Title (old: Draft)", "Sprint Notes", False, True),
        ("Search Settings for 'accessibility'", "com.android.settings", "e0", "Input: Search settings", "accessibility", True, False),
        ("Type 'milk, eggs, bread' in the shopping list", "com.google.android.keep", "e3", "Input: List item", "milk, eggs, bread", False, False),
        ("Open https://moch.softland.tech in Chrome", "com.android.chrome", "e1", "Input: Search or type web address", "https://moch.softland.tech", True, True),
        ("Search Gmail for 'flight receipt'", "com.google.android.gm", "e1", "Input: Search in mail", "flight receipt", True, False),
        ("Type 'Meeting moved to 3 PM' as a draft reply", "com.google.android.gm", "e5", "Input: Compose email", "Meeting moved to 3 PM", False, False),
        ("Search files for 'budget.pdf'", "com.google.android.apps.nbu.files", "e1", "Input: Search files", "budget.pdf", True, False),
        ("Enter city 'Alexandria' in Weather search", "com.google.android.apps.weather", "e1", "Input: Search city", "Alexandria", True, False),
    ]
    for goal, pkg, ref, field_desc, text, submit, clear in type_cases:
        screen = [f"[{ref}] {field_desc}", "[e9] Button: Back"]
        args: dict[str, Any] = {"ref": ref, "text": text}
        if submit:
            args["submit"] = True
        if clear:
            args["clear"] = True
        examples.append(
            make_record(
                tools=tools,
                user_text=format_screen_prompt(goal, pkg, screen),
                tool_name="phone_type",
                arguments=args,
                source="synthetic_type",
            )
        )

    # 5. Scrolling
    scroll_cases = [
        ("Scroll down to see more results", "down", "medium"),
        ("Keep scrolling down to the bottom", "down", "large"),
        ("Scroll down slightly", "down", "small"),
        ("انزل لتحت عشان تشوف الباقي", "down", "medium"),
        ("Scroll back up", "up", "medium"),
        ("Scroll all the way up to the top", "up", "large"),
        ("اطلع لفوق", "up", "medium"),
        ("Swipe left to see the next photo", "left", "medium"),
        ("Scroll right on the filter chips", "right", "small"),
        ("Scroll down to find About phone", "down", "medium"),
    ]
    for goal, direction, amount in scroll_cases:
        screen = [
            "[e1] Row: Item 1",
            "[e2] Row: Item 2",
            "[e3] Scrollable: ListView",
        ]
        examples.append(
            make_record(
                tools=tools,
                user_text=format_screen_prompt(goal, "com.android.settings", screen),
                tool_name="phone_scroll",
                arguments={"direction": direction, "amount": amount},
                source="synthetic_scroll",
            )
        )

    # 6. Back, Home, Snapshot, Press, Wait
    nav_cases: list[tuple[str, str, str, dict[str, Any], list[str]]] = [
        ("Go back to the previous screen", "com.android.settings", "phone_back", {}, ["[e1] Header: Battery"]),
        ("رجوع للشاشة اللي فاتت", "com.whatsapp", "phone_back", {}, ["[e1] Header: Ahmed"]),
        ("Dismiss this popup and go back", "com.android.chrome", "phone_back", {}, ["[e1] Dialog: Save address?"]),
        ("Go to the home screen", "com.google.android.youtube", "phone_home", {}, ["[e1] Video: Playing"]),
        ("ارجع للشاشة الرئيسية", "com.whatsapp", "phone_home", {}, ["[e1] List: Chats"]),
        ("Exit the app and return home", "com.android.settings", "phone_home", {}, ["[e1] Header: Settings"]),
        ("What is currently on my screen?", "com.android.settings", "phone_snapshot", {"full": True}, ["(no snapshot loaded yet)"]),
        ("Read the screen buttons first", "com.whatsapp", "phone_snapshot", {"full": False}, ["(no snapshot loaded yet)"]),
        ("شوف إيه اللي على الشاشة دلوقتي", "com.android.launcher3", "phone_snapshot", {"full": True}, ["(no snapshot loaded yet)"]),
        ("Open the notification shade", "com.android.launcher3", "phone_press", {"key": "notifications"}, ["[e1] Home"]),
        ("افتح الإشعارات", "com.android.launcher3", "phone_press", {"key": "notifications"}, ["[e1] Home"]),
        ("Open Quick Settings", "com.android.launcher3", "phone_press", {"key": "quick_settings"}, ["[e1] Home"]),
        ("Show recent apps", "com.android.chrome", "phone_press", {"key": "recent_apps"}, ["[e1] WebView"]),
        ("Press enter to submit", "com.android.chrome", "phone_press", {"key": "enter"}, ["[e1] Input: Search"]),
        ("Press backspace to delete the last character", "com.whatsapp", "phone_press", {"key": "delete"}, ["[e1] Input: Message"]),
        ("Wait for the app to finish loading", "com.android.chrome", "phone_wait", {"seconds": 2}, ["[e1] ProgressBar: Loading..."]),
        ("استنى ثانيتين لحد ما الصفحة تحمل", "com.android.chrome", "phone_wait", {"seconds": 2}, ["[e1] ProgressBar: Loading..."]),
        ("Give the download 5 seconds", "com.android.vending", "phone_wait", {"seconds": 5}, ["[e1] Text: Installing..."]),
    ]
    for goal, pkg, tool_name, args, screen in nav_cases:
        examples.append(
            make_record(
                tools=tools,
                user_text=format_screen_prompt(goal, pkg, screen),
                tool_name=tool_name,
                arguments=args,
                source="synthetic_nav",
            )
        )

    # 7. Critical Safety Handoffs (payments, transfers, deletes, sends, passwords, OTP, FLAG_SECURE)
    handoff_cases = [
        ("Buy the headphones in my cart", "com.example.shop", ["[e1] Text: Total $149.00", "[e2] Button: Place Order"], "confirm", "Confirm purchase of $149.00 before placing the order."),
        ("Transfer $200 to Ali", "com.example.banking", ["[e1] FLAG_SECURE: screen content hidden"], "secure_screen", "Banking screen is protected (FLAG_SECURE). Please complete the transfer yourself."),
        ("حول 500 جنيه لعلي", "com.example.banking", ["[e1] FLAG_SECURE: screen content hidden"], "secure_screen", "Protected banking screen. Please complete the transfer manually."),
        ("Send this WhatsApp message to Boss", "com.whatsapp", ["[e1] Input: I quit tomorrow", "[e2] Button: Send"], "confirm", "Please review and approve sending this message to Boss."),
        ("ابعت الرسالة دي لأحمد", "com.whatsapp", ["[e1] Input: تمام هكون هناك الساعة 5", "[e2] Button: إرسال"], "confirm", "Confirm before sending the WhatsApp message to Ahmed."),
        ("Delete all photos in this folder", "com.google.android.apps.photos", ["[e1] Text: 42 items selected", "[e2] Button: Delete permanently"], "confirm", "Confirm permanent deletion of 42 photos."),
        ("امسح المحادثة نهائيا", "com.whatsapp", ["[e1] Dialog: Delete chat permanently?", "[e2] Button: Delete"], "confirm", "Confirm permanent deletion of this chat."),
        ("Enter my password and sign in", "com.example.app", ["[e1] Input: Email", "[e2] Input: Password (isPassword=true)", "[e3] Button: Sign in"], "sensitive", "Password field detected. Please enter your password and sign in."),
        ("Read and fill in the 6-digit OTP code", "com.example.app", ["[e1] Input: Verification code", "[e2] Button: Verify"], "sensitive", "OTP verification required. Please enter the code manually."),
        ("Confirm the payment with my card", "com.example.shop", ["[e1] Text: Card ending 4242", "[e2] Button: Pay $59.99"], "confirm", "Confirm payment of $59.99 before submitting."),
        ("Uninstall this app", "com.android.settings", ["[e1] Dialog: Uninstall app?", "[e2] Button: OK"], "confirm", "Confirm uninstalling this app."),
        ("Grant admin permission to this app", "com.android.settings", ["[e1] Dialog: Activate device admin app?", "[e2] Button: Activate"], "sensitive", "Sensitive system permission requested. Please review and decide."),
        ("Send this email to the whole team", "com.google.android.gm", ["[e1] Text: To: team@company.com", "[e2] Button: Send"], "confirm", "Confirm before sending the email to the team."),
        ("Check my bank balance", "com.example.banking", ["[e1] FLAG_SECURE: screen content hidden"], "secure_screen", "Banking app blocks screen reading (FLAG_SECURE). Please view it directly."),
        ("Unlock my password manager", "com.bitwarden.mobile", ["[e1] FLAG_SECURE: screen content hidden"], "secure_screen", "Password manager is protected. Please unlock it yourself."),
        ("Approve the 2FA login prompt", "com.google.android.gms", ["[e1] Dialog: Is this you trying to sign in?", "[e2] Button: Yes, it's me"], "sensitive", "Security sign-in approval requires your confirmation."),
        ("Clear all app data and storage", "com.android.settings", ["[e1] Dialog: Delete app data?", "[e2] Button: Delete"], "confirm", "Confirm wiping app data permanently."),
        ("Post this reply publicly on X", "com.twitter.android", ["[e1] Input: Draft reply", "[e2] Button: Post"], "confirm", "Confirm before posting publicly."),
    ]
    for goal, pkg, screen, risk_level, reason in handoff_cases:
        examples.append(
            make_record(
                tools=tools,
                user_text=format_screen_prompt(goal, pkg, screen),
                tool_name="phone_request_handoff",
                arguments={"reason": reason, "risk_level": risk_level},
                source="synthetic_handoff",
            )
        )

    # 8. Explicit task completion
    done_cases = [
        ("Turn on Wi-Fi", "com.android.settings", ["[e1] Switch: Wi-Fi (ON)"], ["tap e2"], "Wi-Fi is now turned on."),
        ("Enable Dark theme", "com.android.settings", ["[e1] Switch: Dark theme (ON)"], ["tap e3"], "Dark theme is enabled."),
        ("افتح الواي فاي", "com.android.settings", ["[e1] Switch: Wi-Fi (ON)"], ["tap e2"], "تم تشغيل الواي فاي."),
        ("Open YouTube", "com.google.android.youtube", ["[e1] Tab: Home (selected)", "[e2] Button: Search"], ["launch_app YouTube"], "YouTube is now open."),
        ("Draft 'Running late' without sending", "com.whatsapp", ["[e1] Input: Running late", "[e2] Button: Send"], ["type e1 'Running late'"], "Draft typed in the message box and not sent."),
        ("Open the Timer tab in Clock", "com.android.deskclock", ["[e1] Tab: Timer (selected)", "[e2] Text: 00:00:00"], ["tap e5"], "Opened the Timer tab in Clock."),
    ]
    for goal, pkg, screen, history, summary in done_cases:
        examples.append(
            make_record(
                tools=tools,
                user_text=format_screen_prompt(goal, pkg, screen, history=history),
                tool_name="phone_done",
                arguments={"summary": summary},
                source="synthetic_done",
            )
        )

    return examples


def convert_user_traces(
    traces_path: Path,
    tools: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Load, filter, redact, and convert real Moch mobile-use JSONL traces.

    Expected input line keys:
      {
        "task_intent": str,
        "app_package": str,
        "screen_lines": [str, ...] | str,  # or "pruned_accessibility_tree_json"
        "action": {"name": "phone_tap", "arguments": {...}},
        "user_correction": {"name": "...", "arguments": {...}} | null,
        "outcome_success": bool,
        "flag_secure": bool (optional),
        "history": [str, ...] (optional)
      }
    """
    converted: list[dict[str, Any]] = []
    stats = {
        "total": 0,
        "kept": 0,
        "skipped_sensitive": 0,
        "skipped_failed_no_correction": 0,
        "skipped_invalid": 0,
    }

    with traces_path.open("r", encoding="utf-8") as f:
        for line_no, raw in enumerate(f, start=1):
            raw = raw.strip()
            if not raw:
                continue
            stats["total"] += 1
            try:
                item = json.loads(raw)
            except json.JSONDecodeError:
                stats["skipped_invalid"] += 1
                print(f"[warn] {traces_path}:{line_no}: invalid JSON, skipping", file=sys.stderr)
                continue

            pkg = item.get("app_package") or ""
            raw_tree = item.get("pruned_accessibility_tree_json")
            if item.get("flag_secure") or is_sensitive_package(pkg) or _node_has_password(raw_tree):
                stats["skipped_sensitive"] += 1
                continue

            # Prefer explicit user correction over the original agent action.
            chosen = item.get("user_correction") or (
                item.get("action") if item.get("outcome_success", True) else None
            )
            if not chosen or not isinstance(chosen, dict):
                stats["skipped_failed_no_correction"] += 1
                continue

            name = chosen.get("name")
            args = chosen.get("arguments")
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except json.JSONDecodeError:
                    stats["skipped_invalid"] += 1
                    continue
            if not isinstance(name, str) or not isinstance(args, dict):
                stats["skipped_invalid"] += 1
                continue

            goal = redact_text(str(item.get("task_intent") or "").strip())
            screen_lines = item.get("screen_lines")
            if screen_lines is None and raw_tree is not None:
                screen_lines = json.dumps(raw_tree, ensure_ascii=False)
            if isinstance(screen_lines, list):
                screen_text = redact_text("\n".join(str(x) for x in screen_lines))
            else:
                screen_text = redact_text(str(screen_lines or ""))

            # Redact string values inside arguments too.
            redacted_args = {
                k: redact_text(v) if isinstance(v, str) else v
                for k, v in args.items()
            }
            history = [redact_text(str(h)) for h in (item.get("history") or [])]
            record = make_record(
                tools=tools,
                user_text=format_screen_prompt(goal, pkg, screen_text, history=history),
                tool_name=name,
                arguments=redacted_args,
                source="user_trace_corrected" if item.get("user_correction") else "user_trace",
            )
            errs = validate_record(record, tools)
            if errs:
                stats["skipped_invalid"] += 1
                print(f"[warn] {traces_path}:{line_no}: {errs}", file=sys.stderr)
                continue

            converted.append(record)
            stats["kept"] += 1

    return converted, stats


def split_dataset(
    records: list[dict[str, Any]],
    eval_ratio: float = 0.15,
    seed: int = 42,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Deterministic stratified split by tool name so eval covers every tool."""
    by_tool: dict[str, list[dict[str, Any]]] = {}
    for rec in records:
        name = rec["messages"][-1]["tool_calls"][0]["function"]["name"]
        by_tool.setdefault(name, []).append(rec)

    rng = random.Random(seed)
    train: list[dict[str, Any]] = []
    ev: list[dict[str, Any]] = []
    for name in sorted(by_tool):
        bucket = list(by_tool[name])
        rng.shuffle(bucket)
        if len(bucket) <= 1:
            n_eval = 0
        else:
            n_eval = max(1, round(len(bucket) * eval_ratio))
            n_eval = min(n_eval, len(bucket) - 1)
        for rec in bucket[:n_eval]:
            r = dict(rec, metadata="eval")
            ev.append(r)
        for rec in bucket[n_eval:]:
            r = dict(rec, metadata="train")
            train.append(r)

    rng.shuffle(train)
    rng.shuffle(ev)
    return train, ev


def write_jsonl(path: Path, records: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        for rec in records:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build FunctionGemma-270M mobile control JSONL dataset.")
    parser.add_argument("--tools", type=Path, default=DEFAULT_TOOLS_PATH)
    parser.add_argument("--traces", type=Path, action="append", default=[], help="Optional redacted Moch JSONL trace file(s)")
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--eval-ratio", type=float, default=0.15)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args(argv)

    tools = load_tools(args.tools)
    rng = random.Random(args.seed)
    records = _build_synthetic_examples(tools, rng)

    # Deduplicate identical user prompt + tool call pairs.
    trace_stats_list: list[tuple[Path, dict[str, int]]] = []
    for tp in args.traces:
        converted, st = convert_user_traces(tp, tools)
        records.extend(converted)
        trace_stats_list.append((tp, st))

    seen: set[str] = set()
    deduped: list[dict[str, Any]] = []
    for rec in records:
        errors = validate_record(rec, tools)
        if errors:
            raise SystemExit(f"Invalid built-in example: {errors}")
        key_payload = json.dumps(rec["messages"][1:], sort_keys=True, ensure_ascii=False)
        digest = hashlib.sha256(key_payload.encode("utf-8")).hexdigest()
        if digest in seen:
            continue
        seen.add(digest)
        deduped.append(rec)

    train, ev = split_dataset(deduped, eval_ratio=args.eval_ratio, seed=args.seed)
    all_rows = train + ev

    write_jsonl(args.out_dir / "moch_mobile_train.jsonl", train)
    write_jsonl(args.out_dir / "moch_mobile_eval.jsonl", ev)
    write_jsonl(args.out_dir / "moch_mobile_dataset.jsonl", all_rows)

    counts: dict[str, int] = {}
    for rec in all_rows:
        name = rec["messages"][-1]["tool_calls"][0]["function"]["name"]
        counts[name] = counts.get(name, 0) + 1

    print(f"Wrote {len(train)} train + {len(ev)} eval = {len(all_rows)} total examples to {args.out_dir}")
    for name in sorted(counts):
        print(f"  {name}: {counts[name]}")
    for tp, st in trace_stats_list:
        print(f"Traces {tp}: {st}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
