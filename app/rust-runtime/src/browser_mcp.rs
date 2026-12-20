//! `moch-browser` — the ONE browser tool server every thinker uses.
//!
//! Moch's Browser screen hosts real, visible WebViews; a Kotlin loopback relay
//! (`CdpRelay.kt`) proxies `127.0.0.1:<port>/<token>/…` to their DevTools
//! socket. This module is the agent-facing half: an MCP server on the host
//! that exposes the browser as tools. Whoever the thinker is — Hermes,
//! OpenCode, or one that does not exist yet — gets the same tool table by
//! being pointed at this server's URL (`seed_opencode_config`,
//! `MOCH_BROWSER_MCP_URL` for Hermes), and nothing browser-specific lives
//! inside a thinker.
//!
//! Every call opens a fresh WebSocket to the ACTIVE page target (resolved via
//! `/json/list` per call), so a tab switch reaches the next call with no
//! session to re-sync.
//!
//! Auth: the URL's first path segment is a per-install token
//! (`mcp_server::path_authorizes`). The state file (`<hermes home>/browser/
//! mcp.json`) is written before the first client can connect, and is the only
//! place the token meets disk.
//!
//! Relay vs page errors are kept apart on purpose: a relay that is not
//! listening needs the user to open the Browser screen once; a relay with no
//! page target needs `browser_navigate`. Telling the model the wrong one sends
//! it in circles.

use crate::mcp_server::{self, Dispatch, McpServer, ToolResult};
use crate::state::{generate_token_hex, get_config};
use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tungstenite::{connect, Message};

const MCP_SERVER_NAME: &str = "moch-browser";
const MCP_SERVER_VERSION: &str = "2.0.0";
const PREFERRED_PORT: u16 = 9336;
/// Bounding a navigation: how long `browser_navigate` waits for the page.
const NAV_SETTLE_S: u64 = 15;
const NAV_POLL_MS: u64 = 100;
const HANDOFF_WAIT_S: u64 = 90;
/// Compact snapshot budget — Hermes' own `browser.snapshot_threshold` default.
const SNAPSHOT_CHARS: usize = 15_000;
const EVAL_CHARS: usize = 8_000;
const SCREENSHOT_MAX_SIDE_PX: f64 = 1280.0;
const STATE_FILE: &str = "mcp.json";

const RELAY_DOWN_TEXT: &str = "The Moch browser relay is not running — there is no browser to drive right now. Ask the user to open the Browser screen in Moch once (drawer → Browser), then retry.";
const NO_PAGE_TEXT: &str = "No open browser tab to act on. Call browser_navigate first (it opens a tab when none is open), or ask the user to open the Browser screen in Moch.";

// ── Failure classes ────────────────────────────────────────────────────────

/// Why a browser tool could not do what was asked. The text is what the model
/// reads, so each variant names the one action that fixes it.
#[derive(Debug)]
enum Fail {
    /// The Kotlin relay is not listening.
    RelayDown,
    /// Relay is up but lists no page target.
    NoPage,
    Other(String),
}

impl Fail {
    fn text(&self) -> String {
        match self {
            Fail::RelayDown => RELAY_DOWN_TEXT.to_string(),
            Fail::NoPage => NO_PAGE_TEXT.to_string(),
            Fail::Other(msg) => msg.clone(),
        }
    }
}

type R<T> = Result<T, Fail>;

fn other<T>(msg: impl Into<String>) -> R<T> {
    Err(Fail::Other(msg.into()))
}

// ── Server state ───────────────────────────────────────────────────────────

#[derive(Clone)]
struct Live {
    url: String,
}

static LIVE: OnceLock<Mutex<Option<Live>>> = OnceLock::new();

fn live_lock() -> &'static Mutex<Option<Live>> {
    LIVE.get_or_init(|| Mutex::new(None))
}

/// `http://127.0.0.1:<port>/<token>` once the server is up in this process.
pub fn endpoint() -> Option<String> {
    live_lock().lock().ok()?.as_ref().map(|l| l.url.clone())
}

fn state_path(home: &Path) -> PathBuf {
    home.join("browser").join(STATE_FILE)
}

/// The per-install token, minted on first use. A stable token keeps the URL
/// seeded into a thinker's config valid across restarts (OpenCode reads its
/// config once, at server start).
fn load_or_mint_token(path: &Path) -> String {
    let existing = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("token").and_then(|t| t.as_str()).map(str::to_string))
        .filter(|t| t.len() >= 32 && t.bytes().all(|b| b.is_ascii_hexdigit()));
    existing.unwrap_or_else(|| generate_token_hex(16))
}

fn write_state(path: &Path, token: &str, port: u16, host_pid: u32) -> R<()> {
    let body = json!({"token": token, "port": port, "pid": host_pid}).to_string();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| Fail::Other(format!("mkdir {}: {e}", dir.display())))?;
    }
    // Temp + rename: a reader never sees a half-written state file.
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body.as_bytes()).map_err(|e| Fail::Other(format!("write {}: {e}", tmp.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| Fail::Other(format!("rename {}: {e}", path.display())))?;
    Ok(())
}

/// Start the server if it is not up; returns `{ok, url, started}`.
pub fn ensure_started() -> Value {
    if let Some(url) = endpoint() {
        return json!({"ok": true, "url": url, "started": false});
    }
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    start_in(&cfg.hermes_home, cfg.host_pid)
}

/// `ensure_started` against an explicit home (tests and the dev binary).
pub fn start_in(home: &Path, host_pid: u32) -> Value {
    let mut guard = match live_lock().lock() {
        Ok(g) => g,
        Err(_) => return json!({"ok": false, "error": "server state lock poisoned"}),
    };
    if let Some(live) = guard.as_ref() {
        return json!({"ok": true, "url": live.url, "started": false});
    }
    let path = state_path(home);
    let token = load_or_mint_token(&path);
    let listener = TcpListener::bind(("127.0.0.1", PREFERRED_PORT))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)));
    let listener = match listener {
        Ok(l) => l,
        Err(e) => return json!({"ok": false, "error": format!("bind failed: {e}")}),
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    if let Err(f) = write_state(&path, &token, port, host_pid) {
        return json!({"ok": false, "error": f.text()});
    }
    let url = format!("http://127.0.0.1:{port}/{token}");
    mcp_server::serve(listener, std::sync::Arc::new(make_server()), token);
    *guard = Some(Live { url: url.clone() });
    json!({"ok": true, "url": url, "started": true})
}

/// A string-typed argument. Clients do not all coerce the way the schema
/// asks (Hermes passes a JSON number through untouched), so a number or bool
/// is read as its text rather than silently becoming "missing".
fn arg_str(args: &Value, key: &str) -> String {
    match args.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn make_server() -> McpServer {
    let dispatch: Dispatch = std::sync::Arc::new(|name, args| {
        let s = |key: &str| arg_str(args, key);
        let b = |key: &str| args.get(key).and_then(|v| v.as_bool()).unwrap_or(false);
        let out: R<ToolResult> = match name {
            "browser_navigate" => tool_navigate(&s("url")),
            "browser_snapshot" => tool_snapshot(b("full")),
            "browser_click" => tool_click(&s("ref"), &s("selector"), &s("text")),
            "browser_type" => tool_type(&s("ref"), &s("selector"), &s("text"), b("submit")),
            "browser_scroll" => tool_scroll(&s("direction"), args.get("amount"), &s("ref"), &s("selector")),
            "browser_back" => tool_back(),
            "browser_press" => tool_press(&s("key")),
            "browser_get_images" => tool_get_images(),
            "browser_screenshot" => tool_screenshot(args.get("scale").and_then(|v| v.as_f64())),
            "browser_console" => tool_console(),
            "browser_eval" => tool_eval(&s("expression")),
            "browser_tab_list" => tool_tab_list(),
            "browser_tab_create" => tool_tab_create(&s("url")),
            "browser_tab_close" => tool_tab_close(args.get("tab_id"), args.get("index")),
            "browser_tab_switch" => tool_tab_switch(args.get("tab_id"), args.get("index")),
            "browser_request_handoff" => tool_request_handoff(&s("reason")),
            _ => other(format!("unknown tool: {name}")),
        };
        match out {
            Ok(result) => result,
            Err(fail) => ToolResult::err(fail.text()),
        }
    });
    McpServer { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION, tools: tool_defs(), dispatch }
}

// ── Thinker config seeding ─────────────────────────────────────────────────

/// OpenCode's `opencode.json`, with `mcp.<server_name>` pointing at `url`.
/// Everything already in the file is kept; a file that is not valid JSON is
/// refused rather than replaced (it may hold the user's own servers).
pub fn merge_mcp_entry(
    existing_text: Option<&str>,
    server_name: &str,
    url: &str,
) -> Result<String, String> {
    let mut cfg: serde_json::Map<String, Value> = serde_json::Map::new();
    if let Some(txt) = existing_text {
        if !txt.trim().is_empty() {
            let parsed: Value = serde_json::from_str(txt)
                .map_err(|_| "existing opencode.json is not valid JSON — refusing to overwrite".to_string())?;
            if let Some(obj) = parsed.as_object() {
                cfg = obj.clone();
            }
        }
    }
    let mut mcp_obj = cfg.get("mcp").and_then(|v| v.as_object()).cloned().unwrap_or_default();
    mcp_obj.insert(
        server_name.to_string(),
        json!({"type": "remote", "url": url, "enabled": true}),
    );
    cfg.insert("mcp".to_string(), Value::Object(mcp_obj));
    serde_json::to_string_pretty(&Value::Object(cfg))
        .map(|s| s + "\n")
        .map_err(|e| e.to_string())
}

/// OpenCode's `opencode.json`, with `mcp.moch-browser` pointing at `url`.
pub fn merge_mcp_config(existing_text: Option<&str>, url: &str) -> Result<String, String> {
    merge_mcp_entry(existing_text, MCP_SERVER_NAME, url)
}

/// Write the OpenCode guest's config with this server's URL. Requires the
/// runtime config (the guest tree lives under it).
pub fn seed_opencode_config(url: &str) -> Value {
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let oc_dir = cfg.linux_dir.join("rootfs").join("root").join(".config").join("opencode");
    if let Err(e) = fs::create_dir_all(&oc_dir) {
        return json!({"ok": false, "error": format!("mkdir failed: {e}")});
    }
    let cfg_path = oc_dir.join("opencode.json");
    let existing = fs::read_to_string(&cfg_path).ok();
    let had_existing = existing.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false);
    let merged = match merge_mcp_config(existing.as_deref(), url) {
        Ok(m) => m,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    if let Err(e) = fs::write(&cfg_path, merged) {
        return json!({"ok": false, "error": format!("config write failed: {e}")});
    }
    json!({"ok": true, "path": "/root/.config/opencode/opencode.json", "merged": had_existing})
}

// ── Relay HTTP ─────────────────────────────────────────────────────────────

/// The CDP relay root (`http://127.0.0.1:<port>/<token>`), or `None` when the
/// relay is not running. `BROWSER_CDP_URL` (a plain DevTools root) wins, so
/// the tools also run against a desktop Chromium on a dev machine.
pub fn relay_endpoint() -> Option<String> {
    if let Ok(env) = std::env::var("BROWSER_CDP_URL") {
        let trimmed = env.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.trim_end_matches('/').to_string());
        }
    }
    let cfg = get_config().ok()?;
    let raw = fs::read_to_string(cfg.hermes_home.join("browser").join("relay.json")).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let port = val.get("port")?.as_u64()? as u16;
    let token = val.get("token")?.as_str()?.to_string();
    let pid = val.get("pid")?.as_u64()? as u32;
    // The pid gate: a state file from a previous process describes a dead relay.
    if port > 0 && !token.is_empty() && pid == cfg.host_pid {
        Some(format!("http://127.0.0.1:{port}/{token}"))
    } else {
        None
    }
}

fn parse_http_url(url: &str) -> Result<(String, u16, String), String> {
    let rest = url.strip_prefix("http://").ok_or_else(|| format!("unsupported url: {url}"))?;
    let (host_port, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (host, port) = match host_port.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse::<u16>().map_err(|_| "bad port".to_string())?),
        None => (host_port.to_string(), 80),
    };
    Ok((host, port, path.to_string()))
}

fn http_request(root: &str, path: &str, verb: &str, timeout_s: u64) -> R<(u16, String)> {
    let full = format!("{root}{path}");
    let (host, port, req_path) = parse_http_url(&full).map_err(Fail::Other)?;
    let addr = format!("{host}:{port}");
    let mut stream = match TcpStream::connect_timeout(
        &addr.parse().map_err(|e| Fail::Other(format!("addr: {e}")))?,
        Duration::from_secs(timeout_s.min(10)),
    ) {
        Ok(s) => s,
        // Nothing listening on the relay port IS "relay down".
        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => return Err(Fail::RelayDown),
        Err(e) => return other(format!("relay connect {addr}: {e}")),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(timeout_s)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let req = format!(
        "{verb} {req_path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).map_err(|e| Fail::Other(format!("write: {e}")))?;
    let raw = read_http_response(&mut stream)?;
    let text = String::from_utf8_lossy(&raw);
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return other("malformed HTTP response from the relay");
    };
    let code: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    Ok((code, body.to_string()))
}

/// `header`'s value in an HTTP head, or `None` (case-insensitive name).
fn head_value(head: &[u8], name: &str) -> Option<String> {
    let want = format!("{}:", name.to_ascii_lowercase());
    String::from_utf8_lossy(head)
        .split("\r\n")
        .find_map(|line| line.to_ascii_lowercase().strip_prefix(&want).map(|rest| rest.trim().to_string()))
}

/// One HTTP response from `stream`: head plus exactly the body.
///
/// The body ends where `Content-Length` says, not where the socket closes.
/// Waiting for EOF made every request time out against a DevTools port that
/// keeps connections open (desktop Chrome) — only the relay closes them.
/// Without a length (or on a read timeout with bytes already in hand) whatever
/// arrived is the response: a server that never closes is read until it stops.
fn read_http_response(stream: &mut TcpStream) -> R<Vec<u8>> {
    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    let mut body_start: Option<usize> = None;
    let mut content_length: Option<usize> = None;
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if body_start.is_none() {
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        content_length = head_value(&raw[..pos], "content-length").and_then(|v| v.parse().ok());
                        body_start = Some(pos + 4);
                    }
                }
                if let (Some(start), Some(len)) = (body_start, content_length) {
                    if raw.len() >= start + len {
                        break;
                    }
                }
            }
            Err(e) => {
                if raw.is_empty() {
                    return other(format!("read: {e}"));
                }
                break;
            }
        }
    }
    Ok(raw)
}

/// PUT-then-GET on a mutating `/json` endpoint: Chrome ≥63 demands PUT on
/// `/json/new`, older builds accept GET only. The relay accepts both, and its
/// lifecycle routes round-trip to the RN tab owner (up to ~8 s), hence the
/// wide timeout.
fn relay_lifecycle(root: &str, path: &str) -> R<(u16, String)> {
    let (code, body) = http_request(root, path, "PUT", 10)?;
    if code != 405 {
        return Ok((code, body));
    }
    http_request(root, path, "GET", 10)
}

/// True for the browser's own UI surfaces, which desktop Chrome lists as page
/// targets alongside real tabs (its omnibox popup showed up first in
/// `/json/list` during testing, so "the first entry" drove the address bar
/// instead of the page). The relay lists tabs only, so nothing changes there.
fn is_internal_page(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    ["chrome://", "devtools://", "chrome-devtools://", "chrome-extension://", "chrome-untrusted://", "edge://", "about:"]
        .iter()
        .any(|prefix| lower.starts_with(prefix) && !(prefix == &"about:" && lower == "about:blank"))
}

/// Every entry of `/json/list`, in the endpoint's own order. On the relay the
/// list is the ACTIVE tab only; desktop DevTools lists every target, most
/// recently activated first.
fn listed_pages(root: &str) -> R<Vec<Value>> {
    let (status, body) = http_request(root, "/json/list", "GET", 10)?;
    if status != 200 {
        return other(format!("listing tabs failed (HTTP {status})"));
    }
    let pages: Value =
        serde_json::from_str(&body).map_err(|_| Fail::Other("listing tabs returned non-JSON".into()))?;
    Ok(pages.as_array().cloned().unwrap_or_default())
}

/// The entry a call should drive: the first real page in the listing.
fn pick_active(listed: &[Value]) -> Option<Value> {
    let candidates: Vec<&Value> =
        listed.iter().filter(|p| p.get("id").and_then(|v| v.as_str()).is_some()).collect();
    let chosen = candidates
        .iter()
        .find(|p| !is_internal_page(p.get("url").and_then(|v| v.as_str()).unwrap_or("")))
        .copied()
        .or_else(|| candidates.first().copied())?;
    Some(chosen.clone())
}

/// The ACTIVE page target, `None` when no page target exists. `/json/list` is
/// the relay's active-tab filter by contract.
fn active_page(root: &str) -> R<Option<Value>> {
    Ok(pick_active(&listed_pages(root)?))
}

fn page_id(page: &Value) -> String {
    page.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string()
}

#[derive(Clone, Debug)]
struct Tab {
    id: String,
    title: String,
    url: String,
}

/// Real tabs out of a DevTools listing: page targets only, the browser's own
/// UI surfaces left out, duplicates folded.
fn tabs_from(listing: &[Value]) -> Vec<Tab> {
    let mut seen = std::collections::HashSet::new();
    listing
        .iter()
        .filter(|raw| raw.get("type").and_then(|v| v.as_str()).unwrap_or("page") == "page")
        .filter(|raw| !is_internal_page(raw.get("url").and_then(|v| v.as_str()).unwrap_or("")))
        .filter_map(|raw| {
            let id = raw.get("id").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            if id.is_empty() || !seen.insert(id.clone()) {
                return None;
            }
            Some(Tab {
                id,
                title: raw.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                url: raw.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            })
        })
        .collect()
}

/// Every open tab plus the active tab's id. Prefers `/json/moch-tabs` (the
/// relay's full, unfiltered list); without it — desktop DevTools, an older
/// relay — the plain `/json/list` listing is the tab set.
fn list_tabs(root: &str) -> R<(Vec<Tab>, Option<String>)> {
    let listed = listed_pages(root)?;
    let active_id = pick_active(&listed)
        .map(|p| page_id(&p))
        .filter(|id| !id.is_empty());
    let full: Option<Vec<Value>> = http_request(root, "/json/moch-tabs", "GET", 10)
        .ok()
        .filter(|(status, _)| *status == 200)
        .and_then(|(_, body)| serde_json::from_str::<Value>(&body).ok())
        .and_then(|v| v.as_array().cloned());
    Ok((tabs_from(full.as_deref().unwrap_or(&listed)), active_id))
}

// ── CDP WebSocket ──────────────────────────────────────────────────────────

struct CdpWs {
    socket: tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl CdpWs {
    fn open(root: &str, target_id: &str) -> R<Self> {
        let ws_root = root.strip_prefix("http://").ok_or_else(|| Fail::Other("invalid relay root".into()))?;
        let url = format!("ws://{ws_root}/devtools/page/{}", percent_encode(target_id));
        let (socket, _) = connect(url.as_str()).map_err(|e| Fail::Other(format!("page websocket connect: {e}")))?;
        if let tungstenite::stream::MaybeTlsStream::Plain(ref s) = socket.get_ref() {
            let _ = s.set_read_timeout(Some(Duration::from_secs(30)));
            let _ = s.set_write_timeout(Some(Duration::from_secs(10)));
        }
        Ok(Self { socket, next_id: 0 })
    }

    fn call(&mut self, method: &str, params: Value) -> R<Value> {
        self.next_id += 1;
        let mid = self.next_id;
        let payload = json!({"id": mid, "method": method, "params": params}).to_string();
        self.socket
            .send(Message::Text(payload))
            .map_err(|e| Fail::Other(format!("cdp send: {e}")))?;
        self.wait_for(mid, method)
    }

    fn wait_for(&mut self, mid: u64, method: &str) -> R<Value> {
        loop {
            let msg = self.socket.read().map_err(|e| Fail::Other(format!("cdp read: {e}")))?;
            match msg {
                Message::Text(txt) => {
                    if let Ok(data) = serde_json::from_str::<Value>(&txt) {
                        if data.get("id").and_then(|v| v.as_u64()) == Some(mid) {
                            if let Some(err) = data.get("error") {
                                return other(format!(
                                    "{method} failed: {}",
                                    err.to_string().chars().take(200).collect::<String>()
                                ));
                            }
                            return Ok(data.get("result").cloned().unwrap_or(json!({})));
                        }
                    }
                }
                Message::Ping(p) => {
                    let _ = self.socket.send(Message::Pong(p));
                }
                Message::Close(_) => return other("page websocket closed by relay"),
                _ => {}
            }
        }
    }

    /// `Runtime.evaluate` returning the JS value itself (`returnByValue`).
    /// `awaitPromise` lets an expression say `await fetch(…)`.
    fn evaluate(&mut self, expression: &str, await_promise: bool) -> R<Value> {
        let res = self.call(
            "Runtime.evaluate",
            json!({"expression": expression, "returnByValue": true, "awaitPromise": await_promise}),
        )?;
        if let Some(details) = res.get("exceptionDetails") {
            return other(format!(
                "page evaluation failed: {}",
                details.to_string().chars().take(200).collect::<String>()
            ));
        }
        Ok(res.get("result").and_then(|r| r.get("value")).cloned().unwrap_or(Value::Null))
    }

    /// Evaluate an expression that returns a JSON string; parse it.
    fn evaluate_json(&mut self, expression: &str) -> R<Value> {
        let value = self.evaluate(expression, false)?;
        let text = value.as_str().ok_or_else(|| Fail::Other("page script returned a non-string".into()))?;
        serde_json::from_str(text).map_err(|e| Fail::Other(format!("page script returned invalid JSON: {e}")))
    }
}

/// The `/json/new` request path for `url`: the classic DevTools shape, where
/// the whole query IS the URL. Chrome understands only that shape (it opened
/// a blank tab for `?url=…`); the Moch relay accepts both and decodes once,
/// so this form works against each. Characters that carry URL structure
/// (`:/?&=%#`) stay literal, as in Hermes' own
/// `urllib.parse.quote(url, safe=":/?&=%#")`; everything else is encoded.
fn new_tab_path(url: &str) -> String {
    let mut out = String::with_capacity(url.len());
    for b in url.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b':' | b'/' | b'?' | b'&' | b'=' | b'%' | b'#' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    format!("/json/new?{out}")
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// A WebSocket to the active page, or the precise reason there is none.
fn open_ws() -> R<CdpWs> {
    let root = relay_endpoint().ok_or(Fail::RelayDown)?;
    let page = active_page(&root)?.ok_or(Fail::NoPage)?;
    CdpWs::open(&root, &page_id(&page))
}

// ── Pure helpers (unit-tested) ─────────────────────────────────────────────

/// The bare `eN` id a snapshot hands out. Models emit `@e1`, `[e1]`, `"e1"`;
/// the attribute lookup is literal, so every plausible shape normalizes and a
/// format miss is never reported as a stale ref.
fn normalize_ref(reference: &str) -> String {
    let bare = reference.trim().trim_start_matches('@').trim().trim_matches(['[', ']']).trim();
    // Models quote refs as often as they bracket them: drop one matching pair.
    match bare.chars().next() {
        Some(q @ ('"' | '\'')) if bare.len() >= 2 && bare.ends_with(q) => bare[1..bare.len() - 1].trim().to_string(),
        _ => bare.to_string(),
    }
}

/// The bare tab id: models quote ids and pad them with whitespace.
fn normalize_tab_id(tab_id: Option<&Value>) -> Option<String> {
    let text = match tab_id {
        None | Some(Value::Null) => return None,
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(_) => return None,
    };
    if text.is_empty() {
        return None;
    }
    let unquoted = if text.len() >= 2 && text.starts_with(['"', '\'']) && text.ends_with(text.chars().next().unwrap()) {
        text[1..text.len() - 1].trim().to_string()
    } else {
        text
    };
    if unquoted.is_empty() {
        None
    } else {
        Some(unquoted)
    }
}

/// `value` as a 0-based tab index when it plausibly is one (a number, or a
/// clean integer string). A bool is an integer in JSON — never a tab index.
fn coerce_index(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) => {
            let t = s.trim();
            let digits = t.strip_prefix(['+', '-']).unwrap_or(t);
            if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                t.parse().ok()
            } else {
                None
            }
        }
        _ => None,
    }
}

/// The tab a close/switch call means. Order: explicit id → explicit index →
/// a non-matching id retried as an index → the active tab. With
/// `require_choice` the active-tab default is rejected, so a switch can never
/// silently succeed as a no-op.
fn resolve_tab(
    tabs: &[Tab],
    tab_id: Option<&Value>,
    index: Option<&Value>,
    active_id: Option<&str>,
    require_choice: bool,
) -> Result<Tab, String> {
    let wanted = normalize_tab_id(tab_id);
    let idx_arg = coerce_index(index);
    if wanted.is_some() && idx_arg.is_some() {
        return Err("pass either tab_id or index, not both".into());
    }
    if let Some(wanted) = &wanted {
        if let Some(tab) = tabs.iter().find(|t| &t.id == wanted) {
            return Ok(tab.clone());
        }
    }
    // Models paste positions into tab_id.
    let idx = idx_arg.or_else(|| wanted.as_deref().and_then(coerce_index_str));
    if let Some(idx) = idx {
        let len = tabs.len() as i64;
        if -len > idx || idx >= len {
            return Err(format!("index {idx} is out of range (0..{} for {len} open tab(s))", len.saturating_sub(1)));
        }
        return Ok(tabs[idx.rem_euclid(len) as usize].clone());
    }
    if let Some(wanted) = &wanted {
        let known = tabs.iter().map(|t| t.id.as_str()).collect::<Vec<_>>().join(", ");
        return Err(format!("unknown tab id '{wanted}' — open tabs: {known}"));
    }
    if require_choice {
        return Err("tab_id or index is required (browser_tab_list shows the open tabs)".into());
    }
    if let Some(active) = active_id {
        if let Some(tab) = tabs.iter().find(|t| t.id == active) {
            return Ok(tab.clone());
        }
    }
    tabs.first().cloned().ok_or_else(|| "no open tabs".to_string())
}

fn coerce_index_str(text: &str) -> Option<i64> {
    coerce_index(Some(&Value::String(text.to_string())))
}

/// Only web content can be navigated. `file://` would reach the app's private
/// storage through the WebView and `javascript:` is `browser_eval` by another
/// name; neither is something an agent should be steered into by page text.
fn navigable_url(raw: &str) -> Result<String, String> {
    let url = raw.trim();
    if url.is_empty() {
        return Err("url is required (for example \"https://example.com\")".into());
    }
    let lower = url.to_ascii_lowercase();
    let allowed = lower.starts_with("http://") || lower.starts_with("https://") || url == "about:blank";
    if allowed {
        Ok(url.to_string())
    } else {
        Err(format!(
            "only http:// and https:// URLs can be opened (got \"{url}\") — save files with your file tools and run page script with browser_eval"
        ))
    }
}

/// Everything the model may act on in the visible tab, with `[eN]` refs.
/// Ported from Hermes' `browser_webview._JS_INTERACTIVE`. Unlike the original
/// it never prints an input's typed value into the snapshot: `el.value` came
/// before every other label, so a password field's contents went straight
/// into the prompt. Inputs are labelled by aria-label, placeholder or name.
const JS_INTERACTIVE: &str = r#"(() => {
  const out = [];
  const vw = window.innerWidth, vh = window.innerHeight;
  const sel = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="textbox"], [onclick]';
  let i = 0;
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    const tag = el.tagName.toLowerCase();
    const isInput = tag === 'input' || tag === 'select' || tag === 'textarea';
    const type = tag === 'input' ? (el.type || 'text') : tag;
    let label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim();
    if (!label && !(tag === 'input' && el.type === 'password')) {
      label = (isInput ? '' : (el.value || el.alt || '')) + (el.tagName === 'OPTION' || !isInput ? (el.textContent || '') : '');
    }
    label = label.replace(/\s+/g, ' ').trim().slice(0, 80);
    const ref = 'e' + (++i);
    el.setAttribute('data-moch-ref', ref);
    out.push({ ref, tag, type, name: label,
      href: tag === 'a' ? String(el.href || '') : undefined,
      box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] });
  }
  return JSON.stringify({ url: location.href, title: document.title,
    scroll: Math.round((window.scrollY / Math.max(1, document.documentElement.scrollHeight - vh)) * 100),
    elements: out });
})()"#;

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("")
}

fn format_snapshot(page: &Value) -> String {
    let mut lines = vec![
        format!("URL: {}", s(page, "url")),
        format!("Title: {}", s(page, "title")),
        format!("Scroll: {}%", page.get("scroll").and_then(|v| v.as_i64()).unwrap_or(0)),
        String::new(),
    ];
    if let Some(elements) = page.get("elements").and_then(|v| v.as_array()) {
        for el in elements {
            let label = s(el, "name");
            let quoted = if label.is_empty() { String::new() } else { format!(" \"{label}\"") };
            let href = match el.get("href").and_then(|v| v.as_str()) {
                Some(h) if !h.is_empty() => format!(" -> {h}"),
                _ => String::new(),
            };
            lines.push(format!("[{}] {}{}{}", s(el, "ref"), s(el, "type"), quoted, href));
        }
    }
    lines.join("\n")
}

/// Cut at a line boundary and say so. Unlike Hermes' own snapshot there is no
/// spill file: the thinker's filesystem is not this process's.
fn truncate_snapshot(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut kept = Vec::new();
    let mut chars = 0usize;
    for line in text.split('\n') {
        let len = line.chars().count() + 1;
        if chars + len > max_chars.saturating_sub(120) {
            break;
        }
        kept.push(line);
        chars += len;
    }
    let remaining = text.split('\n').count().saturating_sub(kept.len());
    format!(
        "{}\n\n[... {remaining} more line(s) omitted to stay under {max_chars} characters. Narrow the page down with browser_eval (it returns only what you ask for), or pass full=true for the complete list.]",
        kept.join("\n")
    )
}

/// A JSON literal for embedding in page script.
fn js_str(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into())
}

/// Escapes text for a single-quoted JS string literal (error messages only).
fn esc(text: &str) -> String {
    text.replace('\\', "\\\\").replace('\'', "\\'")
}

/// Which element an action targets: a snapshot ref, or a CSS selector with an
/// optional visible-text filter.
enum Target<'a> {
    Ref(&'a str),
    Selector { css: &'a str, text: &'a str },
}

impl<'a> Target<'a> {
    fn parse(reference: &'a str, selector: &'a str, text: &'a str, verb: &str) -> R<Self> {
        if !normalize_ref(reference).is_empty() {
            Ok(Target::Ref(reference))
        } else if !selector.trim().is_empty() {
            Ok(Target::Selector { css: selector, text })
        } else {
            other(format!("{verb} needs a target: pass `ref` (an id from browser_snapshot, e.g. \"e3\") or `selector` (CSS)."))
        }
    }

    /// Page script that resolves the target to `el` and runs `body`, which
    /// must return a JSON string.
    fn js(&self, body: &str) -> String {
        match self {
            Target::Ref(reference) => {
                let bare = normalize_ref(reference);
                format!(
                    "(() => {{ const el = document.querySelector('[data-moch-ref=\"' + {} + '\"]'); \
                     if (!el) return JSON.stringify({{ok: false, error: 'unknown ref {} — refs are the ids browser_snapshot prints ([e1] means e1); take a fresh browser_snapshot if the page changed'}}); \
                     el.scrollIntoView({{block: 'center'}}); return (() => {{ {} }})(); }})()",
                    js_str(&bare),
                    esc(&bare),
                    body
                )
            }
            Target::Selector { css, text } => {
                let text_filter = if text.is_empty() {
                    String::new()
                } else {
                    format!(" && ((el.innerText || el.value || '')).includes({})", js_str(text))
                };
                format!(
                    "(() => {{ const els = Array.from(document.querySelectorAll({})).filter(el => el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length){text_filter}); \
                     if (!els.length) return JSON.stringify({{ok: false, error: 'no visible element matches the selector{}'}}); \
                     const el = els[0]; el.scrollIntoView({{block: 'center'}}); return (() => {{ {} }})(); }})()",
                    js_str(css),
                    if text.is_empty() { "" } else { " and text" },
                    body
                )
            }
        }
    }
}

/// `(() => { … })()` around statements that return a value. A bare `return`
/// is a SyntaxError at the top level of a `Runtime.evaluate` script (while a
/// CommonJS module — what `node --check file.js` parses — allows it, which is
/// how two of these slipped past the parse guard once).
fn stmts(body: &str) -> String {
    format!("(() => {{ {body} }})()")
}

/// Runs `js`, parses the JSON it returns, and fails on its `ok: false`.
fn act(ws: &mut CdpWs, js: &str) -> R<Value> {
    let out = ws.evaluate_json(js)?;
    if out.get("ok").and_then(|v| v.as_bool()) == Some(false) {
        return other(s(&out, "error"));
    }
    Ok(out)
}

const DESCRIBE: &str = " in the active tab of Moch's in-app browser";

// ── Tools ──────────────────────────────────────────────────────────────────

fn tool_navigate(raw_url: &str) -> R<ToolResult> {
    let url = navigable_url(raw_url).map_err(Fail::Other)?;
    let root = relay_endpoint().ok_or(Fail::RelayDown)?;
    let page = match active_page(&root)? {
        Some(p) => p,
        None => {
            // No tab yet: ask the tab owner for one at this URL.
            let path = new_tab_path(&url);
            match relay_lifecycle(&root, &path) {
                Ok((st, body)) if st >= 400 => {
                    return other(format!(
                        "opening a tab failed (HTTP {st}): {}",
                        body.trim().chars().take(160).collect::<String>()
                    ));
                }
                Ok(_) => {}
                Err(Fail::NoPage) => return Err(Fail::NoPage),
                Err(e) => return Err(e),
            }
            match active_page(&root)? {
                Some(p) => p,
                None => return other("the tab was requested but the relay lists no page yet — if the Browser screen is closed, open it so a tab can mount"),
            }
        }
    };
    let mut ws = CdpWs::open(&root, &page_id(&page))?;
    let before = ws.evaluate("location.href", false).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
    ws.call("Page.navigate", json!({ "url": url }))?;
    // Settle with ONE eval per poll (url + title + readyState together) at a
    // 0.1 s cadence. "Ready" alone would accept the OLD document while a slow
    // navigation is still pending, so also wait for the URL to move — unless
    // the target is the page we are already on (a reload).
    let probe = "JSON.stringify({u: location.href, t: document.title, r: document.readyState === 'interactive' || document.readyState === 'complete' ? 1 : 0})";
    let deadline = Instant::now() + Duration::from_secs(NAV_SETTLE_S);
    let mut final_url = String::new();
    let mut title = String::new();
    while Instant::now() < deadline {
        if let Ok(v) = ws.evaluate(probe, false) {
            if let Some(text) = v.as_str() {
                if let Ok(data) = serde_json::from_str::<Value>(text) {
                    final_url = s(&data, "u").to_string();
                    title = s(&data, "t").to_string();
                    let ready = data.get("r").and_then(|r| r.as_i64()) == Some(1);
                    let moved = final_url != before || final_url == url;
                    if ready && moved {
                        break;
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(NAV_POLL_MS));
    }
    // The tool schema promises a snapshot on navigate; a snapshot failure
    // must never fail the navigation.
    let snapshot = ws
        .evaluate_json(JS_INTERACTIVE)
        .map(|page| format_snapshot(&page))
        .map(|text| format!("\n\n{}", truncate_snapshot(&text, SNAPSHOT_CHARS)))
        .unwrap_or_default();
    let suffix = if title.is_empty() { String::new() } else { format!(" — \"{title}\"") };
    Ok(ToolResult::ok(format!("Navigated to {}{suffix}{snapshot}", if final_url.is_empty() { &url } else { &final_url })))
}

fn tool_snapshot(full: bool) -> R<ToolResult> {
    let mut ws = open_ws()?;
    let page = ws.evaluate_json(JS_INTERACTIVE)?;
    let text = format_snapshot(&page);
    Ok(ToolResult::ok(if full { text } else { truncate_snapshot(&text, SNAPSHOT_CHARS) }))
}

fn describe_target(target: &Target) -> String {
    match target {
        Target::Ref(r) => format!("element {}", normalize_ref(r)),
        Target::Selector { css, .. } => format!("\"{css}\""),
    }
}

fn tool_click(reference: &str, selector: &str, text: &str) -> R<ToolResult> {
    let target = Target::parse(reference, selector, text, "browser_click")?;
    let mut ws = open_ws()?;
    let out = act(&mut ws, &target.js(
        "el.click(); return JSON.stringify({ok: true, tag: el.tagName.toLowerCase(), label: (el.getAttribute('aria-label') || el.innerText || el.value || '').trim().slice(0, 80)});",
    ))?;
    let label = s(&out, "label");
    let quoted = if label.is_empty() { String::new() } else { format!(" \"{label}\"") };
    Ok(ToolResult::ok(format!("Clicked {} {}{}", describe_target(&target), s(&out, "tag"), quoted)))
}

/// The script that fills `el` with `text` and optionally submits. A native
/// value setter plus input/change events is what React/Vue-controlled inputs
/// listen for; assigning `.value` alone is silently ignored by them.
fn type_body(text: &str, submit: bool) -> String {
    format!(
        "el.focus(); \
         const value = {}; \
         const tag = el.tagName; \
         if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {{ \
           const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (tag === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype); \
           Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); \
         }} else if (el.isContentEditable) {{ el.textContent = value; }} else {{ el.value = value; }} \
         el.dispatchEvent(new Event('input', {{bubbles: true}})); \
         el.dispatchEvent(new Event('change', {{bubbles: true}})); \
         let submitted = false; \
         if ({submit}) {{ submitted = true; const form = el.form || el.closest('form'); \
           if (form && typeof form.requestSubmit === 'function') form.requestSubmit(); \
           else el.dispatchEvent(new KeyboardEvent('keydown', {{key: 'Enter', code: 'Enter', bubbles: true}})); }} \
         return JSON.stringify({{ok: true, submitted}});",
        js_str(text)
    )
}

fn tool_type(reference: &str, selector: &str, text: &str, submit: bool) -> R<ToolResult> {
    let target = Target::parse(reference, selector, "", "browser_type")?;
    let mut ws = open_ws()?;
    let out = act(&mut ws, &target.js(&type_body(text, submit)))?;
    let submitted = out.get("submitted").and_then(|v| v.as_bool()).unwrap_or(false);
    Ok(ToolResult::ok(if submitted {
        format!("Typed into {} and submitted the form", describe_target(&target))
    } else {
        format!("Typed into {}", describe_target(&target))
    }))
}

fn tool_scroll(direction: &str, amount: Option<&Value>, reference: &str, selector: &str) -> R<ToolResult> {
    let dir = direction.trim().to_ascii_lowercase();
    let magnitude = amount
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 0.0)
        .unwrap_or(600.0)
        .min(100_000.0) as i64;
    let (dx, dy) = match dir.as_str() {
        "down" | "" => (0, magnitude),
        "up" => (0, -magnitude),
        "right" => (magnitude, 0),
        "left" => (-magnitude, 0),
        bad => return other(format!("direction must be up, down, left or right (got \"{bad}\")")),
    };
    let mut ws = open_ws()?;
    // A targeted scroll brings that element into view; otherwise scroll the page.
    if !normalize_ref(reference).is_empty() || !selector.trim().is_empty() {
        let target = Target::parse(reference, selector, "", "browser_scroll")?;
        act(&mut ws, &target.js("return JSON.stringify({ok: true});"))?;
        return Ok(ToolResult::ok(format!("Scrolled {} into view", describe_target(&target))));
    }
    act(&mut ws, &stmts(&page_scroll_body(dx, dy)))?;
    Ok(ToolResult::ok(format!("Scrolled the page {} by {magnitude} px", if dir.is_empty() { "down" } else { &dir })))
}

fn page_scroll_body(dx: i64, dy: i64) -> String {
    format!("window.scrollBy({dx}, {dy}); return JSON.stringify({{ok: true}});")
}

fn tool_back() -> R<ToolResult> {
    let mut ws = open_ws()?;
    match ws.evaluate_json("history.back(); JSON.stringify({ok: true})") {
        Ok(_) => Ok(ToolResult::ok("Went back in the active tab's history")),
        // history.back() navigated and killed the eval context mid-call: the
        // success case, not a failure.
        Err(Fail::Other(e)) if context_died(&e) => Ok(ToolResult::ok("Went back in the active tab's history (the page navigated)")),
        Err(e) => Err(e),
    }
}

fn context_died(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    e.contains("navigated or closed") || e.contains("execution context was destroyed") || e.contains("cannot find context")
}

fn tool_press(key: &str) -> R<ToolResult> {
    let key = key.trim();
    if key.is_empty() {
        return other("key is required (for example \"Enter\", \"Escape\", \"ArrowDown\")");
    }
    if key.chars().count() > 40 || key.contains(['\'', '\\', '\n']) {
        return other("key must be a short key name like \"Enter\" or \"Tab\"");
    }
    let mut ws = open_ws()?;
    act(&mut ws, &stmts(&press_body(key)))?;
    Ok(ToolResult::ok(format!("Pressed \"{key}\" on the focused element (focus an input first with browser_type)")))
}

fn press_body(key: &str) -> String {
    format!(
        "const el = document.activeElement || document.body; \
         for (const type of ['keydown', 'keypress', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, {{key: {}, code: {}, bubbles: true, cancelable: true}})); \
         return JSON.stringify({{ok: true, on: el.tagName.toLowerCase()}});",
        js_str(key),
        js_str(key)
    )
}

fn tool_get_images() -> R<ToolResult> {
    let mut ws = open_ws()?;
    let images = ws.evaluate(
        "Array.from(document.querySelectorAll('img')).filter(i => i.getBoundingClientRect().width > 20).slice(0, 40).map(i => ({src: i.currentSrc || i.src, alt: i.alt || '', w: Math.round(i.getBoundingClientRect().width), h: Math.round(i.getBoundingClientRect().height)}))",
        false,
    )?;
    Ok(ToolResult::ok(serde_json::to_string_pretty(&images).map_err(|e| Fail::Other(e.to_string()))?))
}

fn tool_screenshot(scale: Option<f64>) -> R<ToolResult> {
    let mut ws = open_ws()?;
    // A page with no layout yet (or a broken one) falls back to phone-ish bounds.
    let (w, h) = ws
        .evaluate_json("JSON.stringify({w: window.innerWidth, h: window.innerHeight})")
        .ok()
        .map(|v| (v.get("w").and_then(|x| x.as_f64()), v.get("h").and_then(|x| x.as_f64())))
        .and_then(|(w, h)| Some((w?, h?)))
        .filter(|(w, h)| *w >= 1.0 && *h >= 1.0)
        .unwrap_or((1080.0, 1920.0));
    // Vision models downscale anyway; cap the long side so the PNG stays small
    // on the wire and in the prompt.
    let mut scale = scale.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(1.0).min(2.0);
    let longest = w.max(h);
    if longest * scale > SCREENSHOT_MAX_SIDE_PX {
        scale = (SCREENSHOT_MAX_SIDE_PX / longest).max(0.1);
    }
    let clipped = json!({
        "format": "png", "captureBeyondViewport": false,
        "clip": {"x": 0, "y": 0, "width": w, "height": h, "scale": scale}
    });
    let result = match ws.call("Page.captureScreenshot", clipped) {
        Ok(r) => r,
        // An older engine without clip support still gives the full viewport.
        Err(_) => ws.call("Page.captureScreenshot", json!({"format": "png"}))?,
    };
    let data = result.get("data").and_then(|v| v.as_str()).ok_or_else(|| Fail::Other("no screenshot data".into()))?;
    let png = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| Fail::Other(format!("screenshot could not be decoded: {e}")))?;
    Ok(ToolResult::image(
        format!("Screenshot of the visible tab ({w} × {h} CSS px, scale {scale:.2})."),
        png,
    ))
}

/// Installs a console tap and returns what it has collected since the previous
/// call: log/warn/error/info plus uncaught errors.
const CONSOLE_TAP_JS: &str = "(() => {\
const w = window;\
if (!w.__mochConsole) {\
w.__mochConsole = [];\
const push = (level) => (...args) => {\
try {\
if (w.__mochConsole.length < 500) w.__mochConsole.push({level, text: args.map(a => {\
try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); }\
}).join(' ')});\
} catch {}\
const orig = w.__mochOrig && w.__mochOrig[level];\
if (orig) orig.apply(console, args);\
};\
w.__mochOrig = {log: console.log.bind(console), warn: console.warn.bind(console),\
error: console.error.bind(console), info: console.info.bind(console)};\
console.log = push('log'); console.warn = push('warn');\
console.error = push('error'); console.info = push('info');\
w.addEventListener('error', (e) => { try {\
if (w.__mochConsole.length < 500) w.__mochConsole.push({level: 'error',\
text: 'Uncaught: ' + e.message}); } catch {} });\
}\
return JSON.stringify(w.__mochConsole.splice(0, w.__mochConsole.length));\
})()";

fn tool_console() -> R<ToolResult> {
    let mut ws = open_ws()?;
    let entries = ws.evaluate_json(CONSOLE_TAP_JS)?;
    let lines: Vec<String> = entries
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|e| format!("[{}] {}", s(e, "level"), s(e, "text")).trim_end().to_string())
                .collect()
        })
        .unwrap_or_default();
    if lines.is_empty() {
        return Ok(ToolResult::ok(
            "No console entries. The tap is installed by the first browser_console call on a page and captures output from that moment on — anything logged during page load before it was not recorded.",
        ));
    }
    Ok(ToolResult::ok(lines.join("\n")))
}

fn tool_eval(expression: &str) -> R<ToolResult> {
    if expression.trim().is_empty() {
        return other("expression is required (a JavaScript expression, e.g. \"document.querySelectorAll('a').length\")");
    }
    let mut ws = open_ws()?;
    let value = ws.evaluate(expression, true)?;
    let text = match &value {
        Value::String(s) => s.clone(),
        Value::Null => "null (the expression returned undefined or null)".to_string(),
        other => serde_json::to_string_pretty(other).map_err(|e| Fail::Other(e.to_string()))?,
    };
    if text.chars().count() > EVAL_CHARS {
        let head: String = text.chars().take(EVAL_CHARS).collect();
        return Ok(ToolResult::ok(format!(
            "{head}\n\n[... result truncated at {EVAL_CHARS} characters — select a smaller part of the data in the expression]"
        )));
    }
    Ok(ToolResult::ok(text))
}

fn tab_json(tabs: &[Tab], active_id: Option<&str>) -> Value {
    Value::Array(
        tabs.iter()
            .map(|t| json!({"id": t.id, "title": t.title, "url": t.url, "active": Some(t.id.as_str()) == active_id}))
            .collect(),
    )
}

fn tool_tab_list() -> R<ToolResult> {
    let root = relay_endpoint().ok_or(Fail::RelayDown)?;
    let (tabs, active_id) = list_tabs(&root)?;
    if tabs.is_empty() {
        return Err(Fail::NoPage);
    }
    Ok(ToolResult::ok(format!(
        "{} open tab(s); the one marked active is what the other browser tools act on:\n{}",
        tabs.len(),
        serde_json::to_string_pretty(&tab_json(&tabs, active_id.as_deref())).map_err(|e| Fail::Other(e.to_string()))?
    )))
}

/// True while a tab has no real title yet: empty, or the address bar's
/// placeholder (the URL without its scheme), which Chrome shows while loading.
fn is_placeholder_title(title: &str, url: &str) -> bool {
    let title = title.trim();
    title.is_empty()
        || [url.trim().trim_start_matches("https://"), url.trim().trim_start_matches("http://")]
            .iter()
            .any(|stripped| !stripped.is_empty() && title == *stripped)
}

fn tool_tab_create(raw_url: &str) -> R<ToolResult> {
    let url = navigable_url(raw_url).map_err(Fail::Other)?;
    let root = relay_endpoint().ok_or(Fail::RelayDown)?;
    let (status, body) = relay_lifecycle(&root, &new_tab_path(&url))?;
    if status != 200 {
        return other(format!(
            "opening a new tab failed (HTTP {status}): {}",
            body.trim().chars().take(200).collect::<String>()
        ));
    }
    let payload: Value = serde_json::from_str(&body).unwrap_or(json!({}));
    let id = payload.get("id").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if id.is_empty() {
        return other("the tab was requested but the relay returned no tab id");
    }
    // New tabs usually open foregrounded; activate so that is guaranteed.
    let _ = relay_lifecycle(&root, &format!("/json/activate/{id}"));
    // The relay fills in the tab's url and then its title a moment after it
    // mounts. Waiting for the title for at most a short grace period makes
    // the answer self-explanatory; it never holds the call for long.
    let deadline = Instant::now() + Duration::from_secs(5);
    let grace = Duration::from_millis(800);
    let mut landed_at: Option<Instant> = None;
    let mut tab = Tab { id: id.clone(), title: String::new(), url: url.clone() };
    while Instant::now() < deadline {
        if let Ok((tabs, _)) = list_tabs(&root) {
            if let Some(found) = tabs.iter().find(|t| t.id == id) {
                tab = found.clone();
                if tab.url != "about:blank" && !tab.url.is_empty() {
                    let landed = *landed_at.get_or_insert_with(Instant::now);
                    if !is_placeholder_title(&tab.title, &tab.url) || landed.elapsed() >= grace {
                        break;
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let title = if tab.title.is_empty() { String::new() } else { format!(" — \"{}\"", tab.title) };
    Ok(ToolResult::ok(format!("Opened a new tab (id {}) and made it active: {}{title}", tab.id, tab.url)))
}

fn tool_tab_close(tab_id: Option<&Value>, index: Option<&Value>) -> R<ToolResult> {
    let root = relay_endpoint().ok_or(Fail::RelayDown)?;
    let (tabs, active_id) = list_tabs(&root)?;
    if tabs.is_empty() {
        return Err(Fail::NoPage);
    }
    let tab = resolve_tab(&tabs, tab_id, index, active_id.as_deref(), false).map_err(Fail::Other)?;
    if tabs.len() <= 1 {
        return other(
            "refusing to close the last remaining tab — the browser always keeps one tab open; navigate it elsewhere with browser_navigate instead",
        );
    }
    let (status, body) = relay_lifecycle(&root, &format!("/json/close/{}", tab.id))?;
    if status != 200 {
        return other(format!(
            "closing the tab failed (HTTP {status}): {} — tab lifecycle needs the Browser screen's tab strip; ask the user if it stays closed",
            body.trim().chars().take(200).collect::<String>()
        ));
    }
    Ok(ToolResult::ok(format!("Closed tab {} ({} remain)", tab.id, tabs.len() - 1)))
}

fn tool_tab_switch(tab_id: Option<&Value>, index: Option<&Value>) -> R<ToolResult> {
    let root = relay_endpoint().ok_or(Fail::RelayDown)?;
    let (tabs, active_id) = list_tabs(&root)?;
    if tabs.is_empty() {
        return Err(Fail::NoPage);
    }
    let tab = resolve_tab(&tabs, tab_id, index, active_id.as_deref(), true).map_err(Fail::Other)?;
    let (status, body) = relay_lifecycle(&root, &format!("/json/activate/{}", tab.id))?;
    if status != 200 {
        return other(format!(
            "switching tabs failed (HTTP {status}): {}",
            body.trim().chars().take(200).collect::<String>()
        ));
    }
    // Show the page switched to, so no extra snapshot call is needed.
    match tool_snapshot(false) {
        Ok(shot) => Ok(ToolResult::ok(format!("Switched to tab {} — {}\n\n{}", tab.id, tab.url, shot.text))),
        Err(_) => Ok(ToolResult::ok(format!("Switched to tab {} — {}", tab.id, tab.url))),
    }
}

fn tool_request_handoff(reason: &str) -> R<ToolResult> {
    let root = relay_endpoint().ok_or(Fail::RelayDown)?;
    let text = if reason.trim().is_empty() { "Moch needs your help in the browser." } else { reason.trim() };
    let page_url = active_page(&root)?.map(|p| p.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string()).unwrap_or_default();
    let path = format!(
        "/moch/handoff?reason={}&url={}&timeout_ms={}",
        percent_encode(&text.chars().take(400).collect::<String>()),
        percent_encode(&page_url.chars().take(2000).collect::<String>()),
        HANDOFF_WAIT_S * 1000
    );
    let (status, body) = http_request(&root, &path, "GET", HANDOFF_WAIT_S + 5)?;
    let payload: Value = serde_json::from_str(&body).unwrap_or(json!({}));
    let err = payload.get("error").and_then(|v| v.as_str()).unwrap_or("").to_string();
    // 200 accepted / 409 declined or already pending / 504 timed out / 503 no UI.
    if status == 200 && payload.get("accepted").and_then(|v| v.as_bool()) == Some(true) {
        return Ok(ToolResult::ok(
            "The human took over the browser. They now own it: stop driving the page and wait until they ask you to continue.",
        ));
    }
    let not_handed = " Control was NOT handed over.";
    if status == 409 {
        if err.contains("already pending") {
            return Ok(ToolResult::ok(format!(
                "Another handoff request is already pending; wait for its outcome.{not_handed}"
            )));
        }
        return Ok(ToolResult::ok(format!(
            "The user declined the handoff. Continue only if it is safe, otherwise say what is blocked.{not_handed}"
        )));
    }
    if status == 504 {
        return other(format!("The handoff request timed out (no answer within {HANDOFF_WAIT_S} s).{not_handed}"));
    }
    if status == 503 {
        return other(format!("The Moch Browser screen is not available right now.{not_handed}"));
    }
    other(format!(
        "handoff failed (HTTP {status}): {}{not_handed}",
        body.trim().chars().take(160).collect::<String>()
    ))
}

// ── Tool table ─────────────────────────────────────────────────────────────

/// The guidance every element-targeted tool shares.
const REFS_DOC: &str = "`ref` is an element id from browser_snapshot (for example \"e3\"); `selector` is a CSS selector used when no ref is given.";

fn tool_defs() -> Vec<Value> {
    let object = |props: Value, required: &[&str]| json!({
        "type": "object",
        "properties": props,
        "required": required,
        "additionalProperties": false
    });
    let str = |doc: &str| json!({"type": "string", "description": doc});
    vec![
        json!({
            "name": "browser_navigate",
            "description": format!("Open a URL{DESCRIBE} (a new tab if none is open), wait for it to load, and return a snapshot: the page URL, title and its visible interactive elements, each with an [eN] id you can act on. http(s) only."),
            "inputSchema": object(json!({"url": str("Absolute http:// or https:// URL to open")}), &["url"])
        }),
        json!({
            "name": "browser_snapshot",
            "description": format!("Read the active tab{DESCRIBE} as text: URL, title, scroll position and every visible interactive element with its [eN] id. Take a fresh snapshot after the page changes — ids from an older snapshot may be gone."),
            "inputSchema": object(json!({"full": {"type": "boolean", "description": "Return the complete element list even when it is long (default: truncated to a budget with a note)"}}), &[])
        }),
        json!({
            "name": "browser_click",
            "description": format!("Click an element{DESCRIBE}. {REFS_DOC} With a selector, `text` restricts the click to the first match whose visible text contains it."),
            "inputSchema": object(json!({
                "ref": str("Element id from browser_snapshot, e.g. \"e3\""),
                "selector": str("CSS selector"),
                "text": str("Only click a match whose visible text contains this")
            }), &[])
        }),
        json!({
            "name": "browser_type",
            "description": format!("Replace the text of an input, textarea, select or contenteditable{DESCRIBE} (fires input/change events, so frameworks pick it up), optionally submitting the form. {REFS_DOC}"),
            "inputSchema": object(json!({
                "ref": str("Element id from browser_snapshot, e.g. \"e3\""),
                "selector": str("CSS selector"),
                "text": str("The text to enter"),
                "submit": {"type": "boolean", "description": "Submit the enclosing form after typing (default false)"}
            }), &["text"])
        }),
        json!({
            "name": "browser_scroll",
            "description": format!("Scroll the page{DESCRIBE} by `amount` pixels (default 600) in a direction, or bring a specific element into view by passing `ref` or `selector`."),
            "inputSchema": object(json!({
                "direction": {"type": "string", "enum": ["down", "up", "left", "right"], "description": "Page scroll direction (default down)"},
                "amount": {"type": "number", "description": "Pixels to scroll (default 600)"},
                "ref": str("Scroll this element (id from browser_snapshot) into view instead of scrolling the page"),
                "selector": str("CSS selector of an element to scroll into view")
            }), &[])
        }),
        json!({
            "name": "browser_back",
            "description": format!("Go back one step in the active tab's history{DESCRIBE}."),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "browser_press",
            "description": format!("Send a key (for example \"Enter\", \"Escape\", \"Tab\", \"ArrowDown\") to the focused element{DESCRIBE}. Type into an input first so it has focus."),
            "inputSchema": object(json!({"key": str("Key name, e.g. \"Enter\"")}), &["key"])
        }),
        json!({
            "name": "browser_get_images",
            "description": format!("List the images visible{DESCRIBE}: source URL, alt text and rendered size."),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "browser_screenshot",
            "description": format!("Capture what is visible{DESCRIBE} as an image attached to the result — use it when the element list does not explain the layout (charts, canvases, images)."),
            "inputSchema": object(json!({"scale": {"type": "number", "description": "Image scale factor, 0.1–2 (default 1; reduced automatically when the page is very large)"}}), &[])
        }),
        json!({
            "name": "browser_console",
            "description": format!("Return console output (log, warn, error, info and uncaught errors) collected{DESCRIBE} since the previous browser_console call. The first call on a page only starts collection."),
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "browser_eval",
            "description": format!("Run a JavaScript expression{DESCRIBE} and return its value: a string as-is, anything else as JSON. Use it to read page data precisely (far cheaper than a full snapshot): e.g. the text of a list, a table as JSON, or an `await fetch(...)` result."),
            "inputSchema": object(json!({"expression": str("A JavaScript expression; may use await")}), &["expression"])
        }),
        json!({
            "name": "browser_tab_list",
            "description": "List the browser's open tabs with id, title and URL; the active one is marked.",
            "inputSchema": object(json!({}), &[])
        }),
        json!({
            "name": "browser_tab_create",
            "description": "Open a new tab at a URL and make it the active tab. http(s) only.",
            "inputSchema": object(json!({"url": str("Absolute http:// or https:// URL")}), &["url"])
        }),
        json!({
            "name": "browser_tab_close",
            "description": "Close one tab (by `tab_id`, by 0-based `index`, or the active tab). The last remaining tab is never closed.",
            "inputSchema": object(json!({
                "tab_id": str("Tab id from browser_tab_list"),
                "index": {"type": "integer", "description": "0-based position from browser_tab_list"}
            }), &[])
        }),
        json!({
            "name": "browser_tab_switch",
            "description": "Make another tab active (by `tab_id` or 0-based `index`) and return its snapshot. The other browser tools act on the active tab.",
            "inputSchema": object(json!({
                "tab_id": str("Tab id from browser_tab_list"),
                "index": {"type": "integer", "description": "0-based position from browser_tab_list"}
            }), &[])
        }),
        json!({
            "name": "browser_request_handoff",
            "description": "Ask the human to take over the Moch browser for a login wall, CAPTCHA, payment step or any action you should not take alone. Shows a Take over prompt and waits (up to 90 s) for the answer. If accepted the human owns the browser — stop driving it until they say continue. A decline or timeout means control was not handed over.",
            "inputSchema": object(json!({"reason": str("Short reason the human is needed")}), &["reason"])
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(id: &str) -> Tab {
        Tab { id: id.into(), title: String::new(), url: String::new() }
    }

    fn v(id: Option<&str>, index: Option<i64>) -> (Option<Value>, Option<Value>) {
        (id.map(|s| Value::String(s.into())), index.map(Value::from))
    }

    #[test]
    fn refs_normalize_every_shape_a_model_emits() {
        for shape in ["e3", " e3 ", "@e3", "[e3]", "@[e3]", "@ e3 ", "\"e3\""] {
            assert_eq!(normalize_ref(shape), "e3", "shape {shape}");
        }
        assert_eq!(normalize_ref(""), "");
        assert_eq!(normalize_ref("[]"), "");
    }

    #[test]
    fn snapshot_text_lists_numbered_elements_and_never_input_values() {
        let page = json!({"url": "https://e.test/a", "title": "Example", "scroll": 37, "elements": [
            {"ref": "e1", "type": "input", "name": "Search", "href": null},
            {"ref": "e2", "type": "a", "name": "Next page", "href": "https://e.test/b"},
            {"ref": "e3", "type": "button", "name": "", "href": null},
        ]});
        assert_eq!(
            format_snapshot(&page),
            "URL: https://e.test/a\nTitle: Example\nScroll: 37%\n\n[e1] input \"Search\"\n[e2] a \"Next page\" -> https://e.test/b\n[e3] button"
        );
        // The tap labels an input without reading what was typed into it, so a
        // password field's contents cannot reach the prompt.
        assert!(!JS_INTERACTIVE.contains("el.value || el.alt || el.textContent"));
        assert!(JS_INTERACTIVE.contains("el.type === 'password'"));
    }

    #[test]
    fn snapshot_truncates_on_a_line_boundary_with_a_count() {
        let text = (0..50).map(|i| format!("[e{i}] link")).collect::<Vec<_>>().join("\n");
        let out = truncate_snapshot(&text, 200);
        assert!(out.ends_with("more line(s) omitted to stay under 200 characters. Narrow the page down with browser_eval (it returns only what you ask for), or pass full=true for the complete list.]"));
        assert!(out.lines().count() < 50);
        assert!(out.contains("[e0] link"));
        let kept = out.lines().filter(|l| l.starts_with("[e")).count();
        let note = out.lines().last().unwrap_or("");
        assert!(note.starts_with(&format!("[... {} more line(s)", 50 - kept)), "{out}");
        assert_eq!(truncate_snapshot("short", 200), "short");
    }

    /// Every page script the tools can build, with arguments that exercise
    /// each format branch.
    fn generated_scripts() -> Vec<(String, String)> {
        let ref_js = Target::parse("@e1", "", "", "x").unwrap();
        let selector_js = Target::parse("", "a.btn", "Next", "x").unwrap();
        let hostile_js = Target::parse("", "a[title=\"]());alert(1);//\"]", "", "x").unwrap();
        let mut scripts = vec![
            ("snapshot".into(), JS_INTERACTIVE.to_string()),
            ("console-tap".into(), CONSOLE_TAP_JS.to_string()),
            ("settle-probe".into(), "JSON.stringify({u: location.href, t: document.title, r: document.readyState === 'interactive' || document.readyState === 'complete' ? 1 : 0})".into()),
            ("images".into(), "Array.from(document.querySelectorAll('img')).filter(i => i.getBoundingClientRect().width > 20).slice(0, 40).map(i => ({src: i.currentSrc || i.src, alt: i.alt || '', w: Math.round(i.getBoundingClientRect().width), h: Math.round(i.getBoundingClientRect().height)}))".into()),
            ];
        for (label, target) in [("ref", &ref_js), ("selector", &selector_js), ("hostile-selector", &hostile_js)] {
            scripts.push((format!("click-{label}"), target.js("el.click(); return JSON.stringify({ok: true, tag: el.tagName.toLowerCase()});")));
            for submit in [false, true] {
                scripts.push((format!("type-{label}-submit{submit}"), target.js(&type_body("he said \"hi\" \\ (ok)", submit))));
            }
            scripts.push((format!("scroll-into-view-{label}"), target.js("return JSON.stringify({ok: true});")));
        }
        scripts.push(("scroll-page".into(), stmts(&page_scroll_body(0, -600))));
        scripts.push(("press".into(), stmts(&press_body("Enter"))));
        scripts.push(("back".into(), "history.back(); JSON.stringify({ok: true})".into()));
        scripts.retain(|(label, _)| label != "back-0");
        scripts
    }

    /// A single misplaced brace once left a `}` inside a string literal and
    /// broke every `browser_type` call; substring assertions on the script
    /// text could not see it. So the scripts are parsed by a real JavaScript
    /// engine. Needs `node` on PATH (CI has it); the structural half below
    /// still runs without it.
    #[test]
    fn every_generated_page_script_is_valid_javascript() {
        let scripts = generated_scripts();
        assert!(scripts.len() >= 19, "{} scripts", scripts.len());
        // Structural half (always): every `{` the wrapper opens is closed and
        // the payload ends the IIFE the wrapper starts.
        for (label, js) in &scripts {
            assert!(js.starts_with("(() =>") || js.starts_with("const el =") || js.starts_with("window.") || js.starts_with("Array.") || js.starts_with("history.") || js.starts_with("JSON."), "{label}: {js}");
            let open = js.matches('{').count();
            let close = js.matches('}').count();
            assert_eq!(open, close, "{label}: unbalanced braces in {js}");
        }
        // Parser half (when node is available).
        let Ok(mut node) = std::process::Command::new("node").arg("--version").stderr(std::process::Stdio::null()).stdout(std::process::Stdio::null()).spawn() else {
            eprintln!("node not found on PATH — skipping the JavaScript parse check");
            return;
        };
        let _ = node.wait();
        let dir = std::env::temp_dir().join(format!("moch-browser-mcp-js-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for (i, (label, js)) in scripts.iter().enumerate() {
            // `.mjs`: in an ES module a top-level `return` is a SyntaxError, exactly as in Runtime.evaluate.
            let file = dir.join(format!("{i}.mjs"));
            fs::write(&file, js).unwrap();
            let out = std::process::Command::new("node").arg("--check").arg(&file).output().unwrap();
            assert!(out.status.success(), "{label} is not valid JavaScript:\n{js}\n{}", String::from_utf8_lossy(&out.stderr));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn new_tab_requests_use_the_classic_shape_both_endpoints_accept() {
        assert_eq!(new_tab_path("https://example.com/a?b=1&c=%20#frag"), "/json/new?https://example.com/a?b=1&c=%20#frag");
        assert_eq!(new_tab_path("https://例え.jp/検索 q"), "/json/new?https://%E4%BE%8B%E3%81%88.jp/%E6%A4%9C%E7%B4%A2%20q");
        assert!(!new_tab_path("https://x.test/").contains("url="), "the url= prefix is not understood by desktop DevTools endpoints");
    }

    #[test]
    fn a_loading_tabs_placeholder_title_is_not_taken_for_its_title() {
        let url = "http://127.0.0.1:8000/next";
        assert!(is_placeholder_title("", url));
        assert!(is_placeholder_title("127.0.0.1:8000/next", url), "Chrome shows the address while loading");
        assert!(!is_placeholder_title("Next page", url));
    }

    #[test]
    fn the_browsers_own_ui_pages_are_never_the_active_page() {
        assert!(is_internal_page("chrome://omnibox-popup.top-chrome/"));
        assert!(is_internal_page("devtools://devtools/bundled/devtools_app.html"));
        assert!(is_internal_page("chrome-extension://abc/popup.html"));
        assert!(is_internal_page("about:srcdoc"), "an embedded frame document is not a tab to drive");
        assert!(!is_internal_page("about:blank"), "an empty tab is a perfectly good navigation target");
        assert!(!is_internal_page("http://127.0.0.1:8000/"));
        assert!(!is_internal_page("HTTPS://example.com/"));
        assert!(!is_internal_page(""));
    }

    #[test]
    fn only_web_urls_are_navigable() {
        assert_eq!(navigable_url(" https://example.com/a?b=1 "), Ok("https://example.com/a?b=1".into()));
        assert_eq!(navigable_url("HTTP://EXAMPLE.COM"), Ok("HTTP://EXAMPLE.COM".into()));
        assert_eq!(navigable_url("about:blank"), Ok("about:blank".into()));
        assert!(navigable_url("file:///data/data/com.hermes.pocket/files/x").is_err());
        assert!(navigable_url("javascript:alert(1)").is_err());
        assert!(navigable_url("intent://scan/#Intent;scheme=zxing;end").is_err());
        assert!(navigable_url("   ").is_err());
    }

    #[test]
    fn tab_ids_and_indexes_normalize() {
        let (id, _) = v(Some("  \"ABC\" "), None);
        assert_eq!(normalize_tab_id(id.as_ref()), Some("ABC".into()));
        let (id, _) = v(Some("'x'"), None);
        assert_eq!(normalize_tab_id(id.as_ref()), Some("x".into()));
        let (id, _) = v(Some("  "), None);
        assert_eq!(normalize_tab_id(id.as_ref()), None);
        assert_eq!(normalize_tab_id(Some(&json!(42))), Some("42".into()));
        assert_eq!(normalize_tab_id(Some(&Value::Null)), None);
        let (_, idx) = v(None, Some(7));
        assert_eq!(coerce_index(idx.as_ref()), Some(7));
        let (_, idx) = v(None, None);
        assert_eq!(coerce_index(Some(&json!("-2"))), Some(-2));
        assert_eq!(coerce_index(Some(&json!("3"))), Some(3));
        assert_eq!(coerce_index(Some(&json!("e3"))), None);
        assert_eq!(coerce_index(Some(&json!(true))), None, "a JSON bool is never an index");
        assert_eq!(coerce_index(idx.as_ref()), None);
    }

    #[test]
    fn tab_resolution_order() {
        let tabs = vec![tab("A"), tab("B"), tab("C")];
        let (id, index) = v(None, None);
        let found = resolve_tab(&tabs, id.as_ref(), index.as_ref(), Some("B"), false).unwrap();
        assert_eq!(found.id, "B", "defaults to the active tab");

        let (id, index) = v(None, None);
        let err = resolve_tab(&tabs, id.as_ref(), index.as_ref(), Some("B"), true).unwrap_err();
        assert!(err.starts_with("tab_id or index is required"), "a switch never no-ops");

        let (id, index) = v(Some("C"), None);
        assert_eq!(resolve_tab(&tabs, id.as_ref(), index.as_ref(), None, false).unwrap().id, "C");

        let (id, index) = v(Some("1"), None);
        assert_eq!(resolve_tab(&tabs, id.as_ref(), index.as_ref(), None, false).unwrap().id, "B", "a bare position pasted into tab_id resolves as an index");

        let (id, index) = v(Some("3"), None);
        let err = resolve_tab(&tabs, id.as_ref(), index.as_ref(), None, false).unwrap_err();
        assert!(err.starts_with("index 3 is out of range (0..2 for 3 open tab(s))"), "{err}");

        let (id, index) = v(Some("Z"), None);
        let err = resolve_tab(&tabs, id.as_ref(), index.as_ref(), None, false).unwrap_err();
        assert!(err.contains("unknown tab id 'Z'") && err.contains("A, B, C"), "{err}");

        let (id, index) = v(None, Some(-1));
        assert_eq!(resolve_tab(&tabs, id.as_ref(), index.as_ref(), None, false).unwrap().id, "C", "negative indexes count from the end");

        let (id, index) = v(Some("A"), Some(0));
        assert!(resolve_tab(&tabs, id.as_ref(), index.as_ref(), None, false).unwrap_err().contains("not both"));

        let (id, index) = v(None, None);
        assert_eq!(resolve_tab(&[], id.as_ref(), index.as_ref(), None, false).unwrap_err(), "no open tabs");
    }

    #[test]
    fn target_script_quotes_and_refuses_to_guess() {
        assert!(matches!(Target::parse("", "", "", "browser_click"), Err(Fail::Other(m)) if m.contains("needs a target")));
        let Target::Ref(r) = Target::parse("@e7", "", "", "x").unwrap() else { panic!("ref") };
        assert_eq!(normalize_ref(r), "e7");
        let js = Target::parse("@e7", "", "", "x").unwrap().js("return JSON.stringify({ok: true});");
        assert!(js.contains(r#"[data-moch-ref="' + "e7" + '"]"#), "{js}");

        let sel = Target::parse("", "a.btn", "Next", "x").unwrap().js("return 1;");
        assert!(sel.contains("querySelectorAll(\"a.btn\")") && sel.contains(".includes(\"Next\")"), "{sel}");
        // A quote inside a selector must stay data, not break out of the literal.
        let hostile = Target::parse("", "a[title=\"]());alert(1);//\"]", "", "x").unwrap().js("return 1;");
        assert!(hostile.contains(r#"a[title=\"]());alert(1);//\"]"#), "{hostile}");
    }

    #[test]
    fn press_rejects_key_names_that_are_not_key_names() {
        assert!(tool_press("   ").is_err());
        assert!(tool_press("Enter'); alert(1); ('").is_err());
    }

    #[test]
    fn relay_down_and_no_page_are_told_apart() {
        // No runtime config and no override: nothing is listening.
        unsafe { std::env::remove_var("BROWSER_CDP_URL") };
        assert_eq!(relay_endpoint(), None);
        assert!(matches!(tool_snapshot(false), Err(Fail::RelayDown)));
        // A configured but dead port is still "relay down", not "no page".
        unsafe { std::env::set_var("BROWSER_CDP_URL", "http://127.0.0.1:9/browser-mcp-test") };
        let saved = std::panic::catch_unwind(|| matches!(tool_tab_list(), Err(Fail::RelayDown)));
        unsafe { std::env::remove_var("BROWSER_CDP_URL") };
        assert!(saved.unwrap_or(true), "connection refused on the relay port is RelayDown");
    }

    #[test]
    fn opencode_config_merge_keeps_the_users_own_settings() {
        let out = merge_mcp_config(Some("{\"theme\":\"dark\"}"), "http://127.0.0.1:9336/abc").unwrap();
        let val: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(val["theme"], "dark");
        assert_eq!(val["mcp"]["moch-browser"]["url"], "http://127.0.0.1:9336/abc");
        assert_eq!(val["mcp"]["moch-browser"]["type"], "remote");
        assert_eq!(val["mcp"]["moch-browser"]["enabled"], true);
        // A second seed replaces only our entry.
        let again = merge_mcp_config(Some(&out), "http://127.0.0.1:9337/def").unwrap();
        let val: Value = serde_json::from_str(&again).unwrap();
        assert_eq!(val["mcp"]["moch-browser"]["url"], "http://127.0.0.1:9337/def");
        assert!(merge_mcp_config(Some("{broken"), "http://127.0.0.1:9336/abc").is_err());
    }

    #[test]
    fn token_is_stable_per_install_and_private_on_disk() {
        let dir = std::env::temp_dir().join(format!("moch-browser-mcp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = state_path(&dir);
        let first = load_or_mint_token(&path);
        assert_eq!(first.len(), 32);
        write_state(&path, &first, 9336, 4242).unwrap();
        assert_eq!(load_or_mint_token(&path), first, "a written token is reused");
        let raw: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!((raw["port"].as_u64(), raw["pid"].as_u64()), (Some(9336), Some(4242)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // A corrupt or short token is replaced rather than trusted.
        fs::write(&path, "{\"token\":\"short\"}").unwrap();
        assert_ne!(load_or_mint_token(&path), "short");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_serves_the_full_tool_table_and_locks_the_door() {
        let dir = std::env::temp_dir().join(format!("moch-browser-mcp-live-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        // Another test in this binary may already have started the server.
        let started = start_in(&dir, 4242);
        assert_eq!(started["ok"], true, "{started}");
        let url = started["url"].as_str().unwrap().to_string();
        assert!(endpoint().is_some());
        let (root, token) = url.rsplit_once('/').unwrap();

        let names: Vec<String> = tool_defs().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names.len(), 16, "every tool in the table has a handler: {names:?}");
        for t in tool_defs() {
            let schema = &t["inputSchema"];
            assert!(schema["type"] == "object");
            for key in t.get("inputSchema").and_then(|s| s.get("required")).and_then(|r| r.as_array()).map(|a| a.as_slice()).unwrap_or(&[]) {
                assert!(schema["properties"].get(key.as_str().unwrap()).is_some(), "{} requires unknown {}", t["name"], key);
            }
        }

        let http = |path: &str, body: &str| -> (u16, String) {
            let addr: std::net::SocketAddr = format!("127.0.0.1:{}", root.rsplit_once(':').unwrap().1).parse().unwrap();
            let mut stream = TcpStream::connect(addr).unwrap();
            let req = format!("POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n{body}", body.len());
            stream.write_all(req.as_bytes()).unwrap();
            let mut raw = String::new();
            stream.read_to_string(&mut raw).unwrap();
            let status = raw.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
            (status, raw.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default())
        };
        let (status, body) = http(&format!("/{token}/mcp"), r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
        assert_eq!(status, 200);
        assert!(body.contains("\"browser_tab_switch\"") && body.contains("\"browser_eval\"") && body.contains("\"browser_request_handoff\""), "{body}");
        let (status, body) = http(&format!("/{token}/mcp"), r#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#);
        assert_eq!((status, body.contains("\"moch-browser\""), body.contains("\"2.0.0\"")), (200, true, true), "{body}");
        // With no relay configured, a tool answers the honest "relay down" text as an error result.
        let (status, body) = http(&format!("/{token}/mcp"), r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_snapshot"}}"#);
        assert_eq!(status, 200);
        assert!(body.contains("\"isError\":true") && body.contains("browser relay is not running"), "{body}");
        assert_eq!(http("/mcp", r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#).0, 403, "no token, no tools");
        let _ = fs::remove_dir_all(&dir);
    }

    /// Drives every tool against a real Chromium over the same HTTP surface a
    /// thinker uses. Skipped unless a browser is provided:
    /// `MOCH_TEST_CHROME=/path/to/chrome cargo test --locked -- --ignored e2e`.
    /// It must run alone: it sets `BROWSER_CDP_URL`, which is process-wide.
    #[test]
    #[ignore = "needs a real Chromium (MOCH_TEST_CHROME)"]
    fn e2e_browser_tools_drive_a_real_page() {
        use std::io::{BufRead, BufReader};
        use std::process::{Child, Command};

        struct Chrome(Child);
        impl Drop for Chrome {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        fn free_port() -> u16 {
            TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
        }

        // ── The site under test ────────────────────────────────────────────
        let site_port = free_port();
        let home = format!(
            r#"<!doctype html><html><head><title>Moch E2E Home</title></head><body>
<h1>Home</h1>
<form action="/search" method="get"><input id="q" name="q" placeholder="Type here"><button type="submit" aria-label="Search">Search</button></form>
<a href="/next">Go next</a>
<button id="counter" type="button">Count</button><span id="n">0</span>
<img src="/logo.svg" width="120" height="40" alt="logo">
<label for="pw">Password</label><input id="pw" type="password" value="hunter2">
<div style="height:3000px"></div><a href="/next">Bottom link</a>
<script>console.log('page loaded'); document.getElementById('counter').addEventListener('click', () => {{
  const n = document.getElementById('n'); n.textContent = String(Number(n.textContent) + 1); }});</script>
</body></html>"#
        );
        let next = r#"<!doctype html><html><head><title>Next page</title></head><body><a href="/">Back home</a></body></html>"#;
        let slow = r#"<!doctype html><html><head><title>Slow page</title></head><body>finally</body></html>"#;
        let site = TcpListener::bind(("127.0.0.1", site_port)).unwrap();
        std::thread::spawn(move || {
            for stream in site.incoming().flatten() {
                let home = home.clone();
                std::thread::spawn(move || {
                    let mut stream = stream;
                    let mut reader = BufReader::new(match stream.try_clone() {
                        Ok(s) => s,
                        Err(_) => return,
                    });
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() {
                        return;
                    }
                    let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                    loop {
                        let mut header = String::new();
                        if reader.read_line(&mut header).is_err() || header.trim().is_empty() {
                            break;
                        }
                    }
                    let (status, kind, body) = match path.as_str() {
                        "/" => ("200 OK", "text/html", home.clone()),
                        "/next" => ("200 OK", "text/html", next.to_string()),
                        "/slow" => {
                            std::thread::sleep(Duration::from_millis(1500));
                            ("200 OK", "text/html", slow.to_string())
                        }
                        "/logo.svg" => ("200 OK", "image/svg+xml", r#"<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="orange"/></svg>"#.to_string()),
                        p if p.starts_with("/search?") => {
                            let q = p.trim_start_matches("/search?q=").replace('+', " ");
                            ("200 OK", "text/html", format!("<!doctype html><title>Search: {q}</title><h1>Results</h1>"))
                        }
                        _ => ("404 Not Found", "text/plain", "nope".to_string()),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                });
            }
        });

        // ── A real browser with DevTools on a local port ──────────────────
        let chrome_path = std::env::var("MOCH_TEST_CHROME").expect("set MOCH_TEST_CHROME to a chrome binary");
        let debug_port = free_port();
        let profile = std::env::temp_dir().join(format!("moch-e2e-profile-{}", std::process::id()));
        let _chrome = Chrome(
            Command::new(&chrome_path)
                .args([
                    "--headless=new",
                    "--no-sandbox",
                    "--disable-gpu",
                    "--disable-dev-shm-usage",
                    "--no-first-run",
                    "--window-size=800,1200",
                    &format!("--remote-debugging-port={debug_port}"),
                    &format!("--user-data-dir={}", profile.display()),
                    "about:blank",
                ])
                .spawn()
                .expect("launch chrome"),
        );
        let debug_root = format!("http://127.0.0.1:{debug_port}");
        let boot_deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if http_request(&debug_root, "/json/version", "GET", 2).is_ok() {
                break;
            }
            assert!(Instant::now() < boot_deadline, "chrome never exposed DevTools");
            std::thread::sleep(Duration::from_millis(200));
        }
        unsafe { std::env::set_var("BROWSER_CDP_URL", debug_root.clone()) };

        // ── The server under test, exactly as a thinker reaches it ────────
        let started = start_in(&profile, std::process::id());
        assert_eq!(started["ok"], true, "{started}");
        let endpoint = started["url"].as_str().unwrap().to_string();
        let call = |name: &str, args: Value| -> (bool, String, usize) {
            let mut stream = TcpStream::connect(("127.0.0.1", endpoint.rsplit_once(':').unwrap().1.split('/').next().unwrap().parse().unwrap())).unwrap();
            let body = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}).to_string();
            // Request-target form: the token is the first path segment.
            let req = format!(
                "POST /{}/mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                endpoint.rsplit_once('/').unwrap().1,
                body.len()
            );
            stream.write_all(req.as_bytes()).unwrap();
            let mut raw = String::new();
            stream.read_to_string(&mut raw).unwrap();
            let reply: Value = serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap();
            let result = &reply["result"];
            let text: String = result["content"].as_array().map(|c| {
                c.iter().filter(|b| b["type"] == "text").map(|b| b["text"].as_str().unwrap_or("").to_string()).collect::<Vec<_>>().join("\n")
            }).unwrap_or_default();
            let image = result["content"].as_array().and_then(|c| c.iter().find(|b| b["type"] == "image")).and_then(|b| b["data"].as_str()).map(|d| d.len()).unwrap_or(0);
            (result["isError"].as_bool().unwrap_or(true), text, image)
        };
        let ok = |name: &str, args: Value| -> String {
            let (is_error, text, _) = call(name, args);
            assert!(!is_error, "{name} failed: {text}");
            text
        };
        let base = format!("http://127.0.0.1:{site_port}");

        // Tabs: the starter tab exists, and the last tab is protected.
        let list = ok("browser_tab_list", json!({}));
        assert!(list.contains("about:blank") && list.starts_with("1 open tab(s)"), "{list}");
        let (refused, text, _) = call("browser_tab_close", json!({"index": 0}));
        assert!((refused, text.contains("last remaining tab")) == (true, true), "{text}");

        // Navigate: snapshot on arrival, refs for the interactive elements.
        let shot = ok("browser_navigate", json!({"url": format!("{base}/")}));
        assert!(shot.starts_with(&format!("Navigated to {base}/")), "{shot}");
        // Same line format as Hermes' own snapshot: an input is listed by its input type ("text").
        assert!(shot.contains("Title: Moch E2E Home") && shot.contains("[e1] text \"Type here\"") && shot.contains("[e2] button \"Search\"") && shot.contains("[e5] password"), "{shot}");
        assert!(shot.contains(&format!("a \"Go next\" -> {base}/next")) && shot.contains("button \"Count\""), "{shot}");
        // Below the fold is not offered, and a password's value never leaves the page.
        assert!(!shot.contains("Bottom link") && !shot.contains("hunter2"), "{shot}");
        let counter_ref = shot.lines().find(|l| l.ends_with("button \"Count\"")).unwrap().split(']').next().unwrap().trim_start_matches('[').to_string();

        // Click by ref → page state really changed (read back with eval).
        let clicked = ok("browser_click", json!({"ref": format!("@{counter_ref}")}));
        assert!(clicked.starts_with(&format!("Clicked element {counter_ref} button \"Count\"")), "{clicked}");
        let count = ok("browser_eval", json!({"expression": "document.querySelector('#n').textContent"}));
        assert_eq!(count.trim(), "1", "a string result is returned as-is, not JSON-quoted");

        // Type + submit → a real navigation to the form's action.
        let typed = ok("browser_type", json!({"selector": "#q", "text": "hello moch", "submit": true}));
        assert!(typed.contains("Typed into \"#q\" and submitted"), "{typed}");
        std::thread::sleep(Duration::from_millis(400));
        let after = ok("browser_snapshot", json!({}));
        assert!(after.contains("Title: Search: hello moch"), "{after}");

        // Back → home again.
        let back = ok("browser_back", json!({}));
        assert!(back.starts_with("Went back"), "{back}");
        std::thread::sleep(Duration::from_millis(400));
        let home_again = ok("browser_snapshot", json!({}));
        assert!(home_again.contains("Title: Moch E2E Home") && home_again.contains("Scroll: 0%"), "{home_again}");

        // Scroll, then read the scroll position back.
        ok("browser_scroll", json!({"direction": "down", "amount": 700}));
        let y: i64 = ok("browser_eval", json!({"expression": "Math.round(window.scrollY)"})).trim().parse().unwrap();
        assert!((650..=750).contains(&y), "scrollY {y}");
        let scroll_pct = ok("browser_snapshot", json!({})).lines().find(|l| l.starts_with("Scroll: ")).unwrap().to_string();
        assert_ne!(scroll_pct, "Scroll: 0%", "{scroll_pct}");
        let into_view = ok("browser_scroll", json!({"ref": counter_ref}));
        assert!(into_view.contains("into view"), "{into_view}");
        assert_eq!(ok("browser_eval", json!({"expression": "Math.round(window.scrollY)"})).trim(), "0", "scrollIntoView went back to the top");

        // Keys, images, screenshots, console.
        ok("browser_press", json!({"key": "Escape"}));
        let images = ok("browser_get_images", json!({}));
        assert!(images.contains("/logo.svg") && images.contains("\"alt\": \"logo\""), "{images}");
        let (is_error, shot_text, image_len) = call("browser_screenshot", json!({}));
        assert!((is_error, shot_text.starts_with("Screenshot of the visible tab"), image_len > 500) == (false, true, true), "{shot_text} image bytes(b64)={image_len}");
        let first = ok("browser_console", json!({}));
        assert!(first.contains("No console entries") || first.contains("[log] page loaded"), "{first}");
        ok("browser_eval", json!({"expression": "console.log('tap works')"}));
        let console = ok("browser_console", json!({}));
        assert!(console.contains("[log] tap works"), "{console}");

        // eval awaits promises and truncates big results honestly.
        let awaited = ok("browser_eval", json!({"expression": "(async () => { const r = await fetch('/next'); return r.status; })()"}));
        assert_eq!(awaited.trim(), "200");
        let big = ok("browser_eval", json!({"expression": "'x'.repeat(20000)"}));
        assert!(big.contains("result truncated at 8000 characters"), "{}", &big[..big.len().min(200)]);

        // A slow navigation is waited for: the OLD page is not reported as the result.
        let slow = ok("browser_navigate", json!({"url": format!("{base}/slow")}));
        assert!(slow.contains(&format!("Navigated to {base}/slow")) && slow.contains("Title: Slow page"), "{slow}");

        // Only web content is navigable.
        let (refused, text, _) = call("browser_navigate", json!({"url": "file:///etc/passwd"}));
        assert!((refused, text.contains("only http:// and https://")) == (true, true), "{text}");
        let (refused, text, _) = call("browser_click", json!({}));
        assert!((refused, text.contains("needs a target")) == (true, true), "{text}");
        let (refused, text, _) = call("browser_click", json!({"ref": "e999"}));
        assert!((refused, text.contains("unknown ref e999")) == (true, true), "{text}");
        let (refused, text, _) = call("browser_tab_switch", json!({}));
        assert!((refused, text.contains("tab_id or index is required")) == (true, true), "{text}");
        let (refused, text, _) = call("browser_tab_switch", json!({"index": 9}));
        assert!((refused, text.contains("out of range")) == (true, true), "{text}");
        // No handoff endpoint on a plain DevTools port (that is the relay's job).
        let (refused, text, _) = call("browser_request_handoff", json!({"reason": "login"}));
        assert!((refused, text.contains("Control was NOT handed over")) == (true, true), "{text}");

        // Tabs: create, list, switch (snapshot of the tab switched to), close.
        let created = ok("browser_tab_create", json!({"url": format!("{base}/next")}));
        assert!(created.starts_with("Opened a new tab") && created.contains("Next page"), "{created}");
        let two = ok("browser_tab_list", json!({}));
        assert!(two.starts_with("2 open tab(s)"), "{two}");
        let ids: Vec<String> = two.lines().filter(|l| l.contains("\"id\":")).map(|l| l.split('"').nth(3).unwrap().to_string()).collect();
        assert_eq!(ids.len(), 2, "{two}");
        let switched = ok("browser_tab_switch", json!({"tab_id": format!(" \"{}\" ", ids[0])}));
        assert!(switched.starts_with(&format!("Switched to tab {}", ids[0])), "{switched}");
        let closed = ok("browser_tab_close", json!({"index": 1}));
        assert!(closed.starts_with(&format!("Closed tab {}", ids[1])) && closed.contains("1 remain"), "{closed}");

        // ── The other side of the wire: Hermes' real MCP client ────────────
        // With MOCH_TEST_PYTHON pointing at a python that has Hermes'
        // dependencies (requirements-guest.txt, the mcp SDK included), the
        // Python integration test drives this same server through Hermes'
        // own discovery, registry, catalog and dispatch.
        if let Ok(python) = std::env::var("MOCH_TEST_PYTHON") {
            let out = Command::new(&python)
                .args(["-m", "unittest", "discover", "-s", "tests", "-p", "test_hermes_mcp_integration.py", "-v"])
                .current_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("python-runtime"))
                .env("MOCH_BROWSER_MCP_URL", &endpoint)
                .env("MOCH_TEST_SITE_URL", &base)
                .env_remove("BROWSER_CDP_URL")
                .output()
                .expect("run the Hermes MCP integration test");
            let report = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            assert!(out.status.success(), "Hermes MCP integration test failed:\n{report}");
            eprintln!("hermes-mcp-integration:\n{report}");
        }
        let _ = fs::remove_dir_all(&profile);
    }
}
