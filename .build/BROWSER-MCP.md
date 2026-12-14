# Browser as an MCP server — one implementation for every thinker

Status: implemented on `feat/browser-mcp` (Rust runtime + host glue). Hermes'
own `browser_*` tools are no longer used on the phone.

## Why

The browser was implemented twice: Hermes had a 15-tool Python backend that
spoke CDP itself (`hermes-src/tools/browser_webview.py`), and OpenCode had a
separate 6-tool Rust MCP server (`rust-runtime/src/browser_mcp.rs`). Adding a
third thinker would have meant a third implementation. A tool inside a thinker
also cannot be shared, versioned or locked down in one place.

So the browser is now a capability the host owns:

```
thinker (Hermes | OpenCode | the next one)
        │  MCP over http://127.0.0.1:<port>/<token>
        ▼
moch-browser  (Rust, browser_mcp.rs)          the ONE tool table + policy
        │  /json/*, CDP websocket
        ▼
CdpRelay (Kotlin) → the app's real WebViews
```

The thinker side is now configuration only: OpenCode reads its URL from
`opencode.json` (`seed_opencode_config`), and Hermes gets it in
`MOCH_BROWSER_MCP_URL` at spawn and in the live `/moch/browser-gate`
notification (`moch.browser_gate`).

## What changed

- **`mcp_server.rs`** — the shared core for Moch's MCP servers (streamable
  HTTP, loopback, `initialize`/`ping`/`tools/list`/`tools/call`, text + image
  content). The phone's device-control server will reuse it.
- **`browser_mcp.rs`** — 16 tools: navigate (returns a snapshot), snapshot
  with `[eN]` refs, click/type/scroll by ref or CSS selector, back, press,
  get_images, screenshot, console, eval, tab list/create/switch/close, and
  handoff. This was 6 tools before; Hermes' Python surface is the reference
  for the rest.
- **Auth** — the token is the first URL path segment, compared in constant
  time (the CDP relay's convention). The previous server accepted any request
  on its loopback port, which every app on the phone can reach. Moch's own
  gateway already had to plug the same hole (BUG-120).
- **Hermes** — `moch.browser_gate.apply(url)` writes
  `mcp_servers.moch-browser`, disables the built-in `browser` toolset,
  **deregisters** Hermes' own `browser_*` tools, and refreshes live sessions.
  Deregistering (not just disabling the toolset) matters: a prompt-cache
  preserving rebuild keeps any still-registered tool
  (`_merge_preserving_prefix`), so existing chats would otherwise have kept
  Python tools that have no backend on this device.
- **Tool Search off** — Hermes hides *every* MCP tool behind
  `tool_search`/`tool_describe`/`tool_call` whenever Tool Search is on, and it
  is on by default. Its own `browser_*` tools were "core" and never hidden.
  For a product whose browser is a headline capability, the browser must not
  become a tool the model has to look up first, so the gate writes
  `tools.tool_search.enabled: off` unless the user set it explicitly.
- **Warm-up machinery removed** — `_prewarm_browser`, `_MOCH_WARMING_NOTE`,
  the gate-off note, their dispatch wrapper and the relay-file arming are
  gone. The server exists before Hermes boots, so there is no cold window to
  poll, and a browser tool called with the relay down returns the one
  instruction that fixes it ("open the Browser screen once") from the server
  itself.
- **`mcp` SDK added** to `requirements-guest.txt`. Hermes' MCP client is
  optional and was never installed on the phone; without the SDK every MCP
  server is silently ignored. The guest venv is keyed on a hash of that file,
  so existing installs pick it up on the next boot.
- **Removed** the superseded Python browser MCP adapter (`oc_browser_mcp.py`)
  and the tests that pinned only the removed mechanisms.

## Hermes's own browser tools stay in the tree

`hermes-src/tools/browser_*.py` is still vendored and still works. The desktop
workspace (`desktop/runtime/moch_desktop/server.py`) deliberately uses it
against a desktop Chromium over plain CDP, where an Android WebView MCP server
has nothing to drive. The phone decides per-talks-to-Hermes via
`browser_gate`; the vendored code is not branched per product.

## How it is tested

- `cargo test --locked` in `app/rust-runtime` — 26 unit tests, including a
  guard that parses every page script the tools generate with node as an ES
  module (a stray brace inside a string once broke every `browser_type`), and
  the token/403 surface.
- The ignored end-to-end test drives a real headless Chrome through the whole
  MCP surface, then runs Hermes' real `mcp` client against the same server:

  ```sh
  MOCH_TEST_CHROME=/path/to/chrome \
  MOCH_TEST_PYTHON=/path/to/python-with-requirements-guest \
  cargo test --locked -- --ignored e2e --nocapture
  ```

  `test_hermes_mcp_integration.py` then proves discovery, tool naming
  (`mcp__moch_browser__browser_navigate`), the catalog the model sees, the
  gate's swap against the real registry and config writer, and a
  navigate → click → read-back through Hermes' own dispatch.
- `python3 -m unittest discover -s tests` — the normal Python suite (fakes the
  hermes side; runs on a bare CPython).

## Open questions

- **Tool latency on device.** Every tool call opens a fresh websocket to the
  active page target. That is deliberate (no session to re-sync across tab
  switches) and cheap on loopback, but it has not been measured on a phone
  under Chrome's background throttling. If it shows up, keep one cached
  socket per task id.
- **`/json/new` shape.** The classic `?<url>` form is used because desktop
  Chrome ignores `?url=`. The relay accepts both; if the relay ever stops
  accepting the classic form, both sides need updating together.
- **Takeover-on-touch** is still a design item (FEATURE-BROWSER.md); the MCP
  surface exposes handoff but no touch listener.
