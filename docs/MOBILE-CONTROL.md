# Moch Mobile Control

Mobile Control is Moch's on-device Android automation layer and the alternative to a
cloud phone-use service: a label-first Accessibility controller wired to the
already-trained **FunctionGemma-270M v3.1** model, with a three-tier router and a
hard OS-side safety gate.

This document is the contract every slice is built against. The canonical tool
schemas and prompt live in `ml/functiongemma-mobile/`:

- `moch_mobile_tools_v3.json` — 11 `phone_*` tools, label-first `target`, no `[eN]` ids.
- `verifier_v3.py` — native FunctionGemma call parser, schema validator, reward.
- `build_dataset_v3.py` — `DEVELOPER_PROMPT` and the exact `Screen:` line format.
- `build_dataset.py` — PII redaction + sensitive-package skip policy for traces.

## Screen format

Everything the model sees is pruned label-first text, one element per line:

```
- Row: Workspace settings
- Button: Sign in
- Switch: Dark mode (ON)
- Tab: Home
- FAB: New chat
- Input: Password (isPassword=true)
- Dialog: Delete conversation?
- ProgressBar: Loading content...
- FLAG_SECURE: screen content hidden
```

`phone_snapshot(full=true)` also emits non-interactive `- Text: <label>` lines.
Labels are `contentDescription`, then source text; for `isPassword` nodes the
text is **never read** — only the hint/description is used and the line is tagged
`(isPassword=true)`.

The prompt keeps the training shape exactly:

```
Goal: <goal>
App: <package>
Recent steps: tap Settings -> screen unchanged        (optional, last 3)
Screen:
- Row: ...
```

The developer message is `DEVELOPER_PROMPT` from `build_dataset_v3.py` verbatim.

## Kotlin relay (`127.0.0.1:9338`)

`MochAccessibilityService` + `MobileRelay` expose a loopback HTTP relay. Like
`CdpRelay`, every path starts with the per-install token stored in
`<HERMES_HOME>/mobile/relay.json` (`{token, port, pid}`); the port falls back to
an ephemeral one when 9338 is taken. A state file whose `pid` is not the live
host process is stale.

All response bodies are JSON. Errors are `{ok:false, error:"..."}`.

| Route (after `/<token>`) | Method | Request | Response |
| --- | --- | --- | --- |
| `/status` | GET | — | `{ok, running, port, accessibilityEnabled, overlayEnabled, enabled, policyMode, policyPackages, traceEnabled, lastError}` |
| `/snapshot` | POST | `{full?:boolean}` | `{ok, app, lines:string[], flagSecure, sensitive, allowed, hasPassword, width, height}` |
| `/tap` | POST | `{target?:string, x?:number, y?:number}` | `{ok, message}` |
| `/type` | POST | `{target:string, text:string, submit?:boolean, clear?:boolean}` | `{ok, message}` |
| `/scroll` | POST | `{direction:"up"\|"down"\|"left"\|"right", amount?:"small"\|"medium"\|"large"}` | `{ok, message}` |
| `/back` | POST | `{}` | `{ok, message}` |
| `/home` | POST | `{}` | `{ok, message}` |
| `/launch_app` | POST | `{app_name:string}` | `{ok, message}` |
| `/press` | POST | `{key:"enter"\|"delete"\|"recent_apps"\|"notifications"\|"quick_settings"}` | `{ok, message}` |
| `/wait` | POST | `{seconds:number}` | `{ok, message}` |
| `/request_handoff` | POST | `{reason:string, risk_level:"confirm"\|"sensitive"\|"secure_screen"}` | `{ok, accepted:boolean, requestId, message}` |
| `/screenshot` | POST | `{}` | `{ok, png_base64, width, height}` or `{ok:false, flagSecure:true}` |
| `/trace` | POST | trace record (see below) | `{ok, written:boolean, reason?}` |

`phone_snapshot` intentionally has no `[eN]` ids: the model taps by label.

### Target matching (Kotlin, in this order)

1. exact
2. case/whitespace-insensitive
3. state suffix stripped — `(ON)`, `(OFF)`, `(مفعل)`, `(مغلق)`, `(isPassword=true)`
4. substring (query in label or label in query)
5. token overlap (`Mask (Private)` ← `Private`)
6. unique fuzzy best — Levenshtein over the normalized and vowel-skeleton forms
   (`Leagues` ← `Lubs`), only when the winner is clearly ahead of every other label

Coordinates `(x, y)` are normalized `0..1`; they are accepted only when the screen
has no semantic children (canvas/WebView). They never override a resolved label.

### Safety gate (OS side, never model-dependent)

`MobileSafety` mirrors the training policy:

- `SENSITIVE_PACKAGES` / substrings from `build_dataset.py`: banking, wallet,
  payment, crypto, authenticator, password, keyguard, biometric.
- Labels: passwords, PINs, passcodes, CVV/CVC, OTP/verification codes, 2FA,
  logins, payments, transfers, purchases, permanent deletes, uninstalls,
  sends/posts/publishes, confirms — English and Arabic.
- `FLAG_SECURE` windows are detected on API 30+ with
  `AccessibilityService.takeScreenshot` (`ERROR_TAKE_SCREENSHOT_SECURE_WINDOW` /
  an effectively black capture). Such screens emit
  `- FLAG_SECURE: screen content hidden` and every action requires handoff.
- The snapshot is hidden for sensitive packages even if the app is on the
  allowlist.

Before tapping/typing/launching a risky element, the relay **hard-pauses on a
`CountDownLatch`** (the `CdpRelay.kt` handoff pattern). It first offers the
request to the React Native prompt (`mochMobileHandoff` event, ~0.8 s grace) so
the user can answer in the `MobileHandoffPrompt` modal; if the app is in the
background it shows a native `TYPE_ACCESSIBILITY_OVERLAY` approval card instead.
A tap on Cancel, a timeout (clamped 1–120 s) or the floating Stop pill resolves
the latch as denied. `phone_request_handoff` uses the same latch; on accept the
controller stops and the human owns the phone.

The overlay HUD is always `TYPE_ACCESSIBILITY_OVERLAY` (never
`SYSTEM_ALERT_WINDOW`): a non-focusable, non-touchable tap reticle and a
draggable Stop pill with a push-to-talk mic button. Stop sets a process-wide
flag that cancels pending handoffs and stops the controller loop.

### App policy

`all` (default) / `allowlist` / `blocklist`. Disallowed packages get a hidden
snapshot and refused actions; they are never sent to a cloud model. Sensitive
packages remain handoff-only regardless of the policy.

## Rust MCP server (`moch-mobile`, `127.0.0.1:9339`)

`app/rust-runtime/src/mobile_mcp.rs` mirrors `browser_mcp.rs`: token-gated
loopback MCP served through `mcp_server::serve`, state at
`<HERMES_HOME>/mobile/mcp.json`, all 11 `phone_*` tools with the v3 schemas
(converted from the canonical OpenAI `function` shape to MCP
`name/description/inputSchema`), dispatching to the Kotlin relay.

It is registered in the shared MCP hub so no thinker has phone-specific code:

- Rust `mcp_hub::upsert_host_server(<HERMES_HOME>/mcp-hub.json, "moch-mobile", url)`
  writes a `{config:{url,enabled:true}, secrets:{}, host:true}` record.
- The OpenCode projection reads the registry (so `moch-mobile` is already in
  `opencode.json`).
- `moch.mcp_hub.sync_host_servers()` (Python) projects only `host:true` records
  at gateway boot, so Hermes gets `mcp_servers.moch-mobile` without the host
  server ever overwriting user-owned Hermes connectors.

Both Hermes and OpenCode therefore get the same `phone_*` tools automatically.

## Local model + three-tier router

The 292 MB `moch-fg270m-q8_0.gguf` is **not** in the APK. The user imports it
from the Mobile Control settings; `MobileControl.importModel(uri)` streams it to
`<HERMES_HOME>/mobile/models/moch-fg270m-q8_0.gguf` and checks the GGUF magic.

`mobile_runner.rs` supervises `llama-server` **inside the existing Alpine/Rust
runtime** (the host process may not exec files from app data). It checks
`llama-server` in the guest, optionally installs it through Alpine's package
manager, spawns it on `127.0.0.1:9337` with the imported model and `--jinja`, and
exposes `status/start/stop` to RN through JNI (`MochNative`). If the guest does
not have the runner and cannot install it, status says so and the settings show
the exact command to run in the Terminal — the model is still usable through
Tier 2.

The controller lives in `app/src/lib/mobileAgent.ts` and picks a tier per step:

- **Tier 0** — deterministic repeat-task cache: `(app_package, goal)` → verified
  label steps in AsyncStorage. Each step is re-checked against the current
  snapshot; any miss falls through to Tier 1.
- **Tier 1** — on-device FunctionGemma v3.1 through
  `http://127.0.0.1:9337/v1/chat/completions`, `temperature: 0`, stop tokens
  `<end_of_turn>` / `<end_function_call>`, exact `DEVELOPER_PROMPT` + training
  prompt. The native call text is parsed with the `verifier_v3.py` rules and
  validated before any action. Offline, private, unlimited calls.
- **Tier 2** — user's Groq BYOK key (or another OpenAI-compatible base URL):
  vision + tool calling using the same 11 tools, plus
  `whisper-large-v3-turbo` for the floating mic button. Triggered only when the
  screen is canvas/empty, Tier 1 fails twice, or the goal asks for reasoning.
  `FLAG_SECURE`, sensitive packages and password screens are never sent to the
  cloud.

Every executed step (from any tier) produces an opt-in local JSONL trace at
`<HERMES_HOME>/mobile/traces.jsonl`:

```json
{"goal":"...","app_package":"...","screen_lines":["..."],"action":{...},"outcome_success":true,"user_correction":false,"ts":"..."}
```

Records are skipped when the package is sensitive, the screen is FLAG_SECURE, or
a password field is present; text is passed through the same conservative PII
redaction as `build_dataset.py` (email, API keys, card/account, phone, OTP/PIN).
The toggle defaults to off.

## React Native surfaces

- `Settings → Mobile Control` (`app/app/mobile-control.tsx`), reached from the
  Settings Agent section: master toggle, accessibility status + Android 13–16
  "Restricted Settings" onboarding (App Info → ⋮ → Allow restricted settings +
  PIN → re-enable), app allow/block list, trace toggle, local model import and
  runner status, Groq BYOK fallback toggle/key, a goal box, and Run/Stop.
- `MobileHandoffPrompt` — themed modal styled after `BrowserHandoffPrompt`;
  receives `mochMobileHandoff` and acks through native `handoffAck`.
- `MobilePttController` — mounted at the root; listens to the pill's
  `mochMobilePttDown/Up` events, records with `expo-audio`, transcribes with
  Groq Whisper and starts the controller with the transcript as the goal.
- i18n catalog `app/src/lib/i18n/mobile.ts` with EN/AR (RTL)/ZH/FR parity.

## Repo layout

| Piece | Files |
| --- | --- |
| Android service | `app/android/app/src/main/java/com/hermes/pocket/mobile/` |
| Android bridge | `MobileControlModule.kt`, `MobileControlPackage.kt`, manifest, `res/xml/moch_accessibility_service.xml` |
| Rust MCP + runner | `app/rust-runtime/src/mobile_mcp.rs`, `mobile_runner.rs`, `mcp_hub.rs`, `hermes_sup.rs`, `opencode_sup.rs`, `lib.rs` |
| Python host hub | `app/python-runtime/moch/mcp_hub.py`, `rpc_mcp_hub.py`, `gateway_server.py` |
| RN controller | `app/src/lib/mobileControl.ts`, `mobileAgent.ts`, `mobileGroq.ts`, `mobileTools.ts` |
| RN UI | `app/src/components/MobileControlSettings.tsx`, `MobileHandoffPrompt.tsx`, `MobilePttController.tsx`, `app/app/mobile-control.tsx` |
| Contracts | `ml/functiongemma-mobile/` (tracked: v3 JSON, verifier, builders) |

## Non-goals / accepted tradeoffs

- No bundled weights, no bundled `llama-server`.
- No bypass of `FLAG_SECURE`, `isAccessibilityDataSensitive`, or password nodes.
- Not federated across users; traces stay on the device.
- Tier 0 is a label-step cache, not a learned policy; a stale step always falls
  back rather than guessing.
