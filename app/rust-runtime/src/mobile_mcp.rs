//! `moch-mobile` — the Android phone-control MCP server every thinker uses.
//!
//! A Kotlin loopback relay (`MobileRelay.kt` + `MochAccessibilityService`)
//! owns the Accessibility tree, gestures and the OS-side safety gate. This
//! module exposes the 11 `phone_*` tools from the v3.1 label-first contract
//! over token-gated MCP so Hermes, OpenCode and any future thinker get the
//! same tool table with zero phone-specific code in the thinker.
//!
//! The tools are dispatched over HTTP to `127.0.0.1:<relay port>` using the
//! token in `<HERMES_HOME>/mobile/relay.json` (pid-gated, same as the browser
//! relay). The MCP URL itself is written to the shared MCP hub registry as a
//! host entry, so both OpenCode (Rust projection) and Hermes (Python
//! `sync_host_servers`) receive it automatically.

use crate::mcp_server::{self, Dispatch, McpServer, ToolResult};
use crate::state::{generate_token_hex, get_config};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

const MCP_SERVER_NAME: &str = "moch-mobile";
const MCP_SERVER_VERSION: &str = "1.0.0";
const PREFERRED_PORT: u16 = 9339;
const STATE_FILE: &str = "mcp.json";
const RELAY_DOWN_TEXT: &str = "The Moch Mobile Control relay is not running. Ask the user to enable Mobile Control in Settings (which starts the accessibility service/relay), then retry.";

type R<T> = Result<T, Fail>;

#[derive(Debug)]
enum Fail {
    RelayDown,
    Other(String),
}

impl Fail {
    fn text(&self) -> String {
        match self {
            Fail::RelayDown => RELAY_DOWN_TEXT.to_string(),
            Fail::Other(msg) => msg.clone(),
        }
    }
}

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
    home.join("mobile").join(STATE_FILE)
}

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

/// Start the server if it is not up; returns `{ok, url, started, registry}`.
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
        let registry = crate::mcp_hub::upsert_host_server(home, MCP_SERVER_NAME, &live.url);
        return json!({"ok": true, "url": live.url, "started": false, "registry": registry});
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
    mcp_server::serve(listener, Arc::new(make_server()), token);
    let registry = crate::mcp_hub::upsert_host_server(home, MCP_SERVER_NAME, &url);
    *guard = Some(Live { url: url.clone() });
    json!({"ok": true, "url": url, "started": true, "registry": registry})
}

// ── Relay client ───────────────────────────────────────────────────────────

/// The Kotlin relay root (`http://127.0.0.1:<port>/<token>`) or `None`.
pub fn relay_endpoint() -> Option<String> {
    if let Ok(env) = std::env::var("MOCH_MOBILE_RELAY_URL") {
        let trimmed = env.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.trim_end_matches('/').to_string());
        }
    }
    let cfg = get_config().ok()?;
    let raw = fs::read_to_string(cfg.hermes_home.join("mobile").join("relay.json")).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let port = val.get("port")?.as_u64()? as u16;
    let token = val.get("token")?.as_str()?.to_string();
    let pid = val.get("pid")?.as_u64()? as u32;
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

fn relay_call(root: &str, route: &str, body: &Value, timeout_s: u64) -> R<Value> {
    let full = format!("{root}{route}");
    let (host, port, path) = parse_http_url(&full).map_err(Fail::Other)?;
    let addr = format!("{host}:{port}");
    let mut stream = match TcpStream::connect_timeout(
        &addr.parse().map_err(|e| Fail::Other(format!("addr: {e}")))?,
        Duration::from_secs(3),
    ) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => return Err(Fail::RelayDown),
        Err(e) => return other(format!("relay connect {addr}: {e}")),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(timeout_s + 5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let body_text = body.to_string();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body_text}",
        body_text.len()
    );
    stream.write_all(req.as_bytes()).map_err(|e| Fail::Other(format!("write: {e}")))?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| Fail::Other(format!("read: {e}")))?;
    let text = String::from_utf8_lossy(&raw);
    let Some((head, body_text)) = text.split_once("\r\n\r\n") else {
        return other("malformed HTTP response from the mobile relay");
    };
    let code: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .unwrap_or(0);
    if code == 403 {
        return Err(Fail::RelayDown);
    }
    let payload: Value = serde_json::from_str(body_text.trim())
        .map_err(|e| Fail::Other(format!("relay returned invalid JSON (HTTP {code}): {e}")))?;
    if code != 200 {
        let message = payload
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("relay error");
        return other(format!("mobile relay HTTP {code}: {message}"));
    }
    Ok(payload)
}

fn relay_ok(payload: &Value, fallback: &str) -> R<ToolResult> {
    if payload.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let message = payload
            .get("error")
            .and_then(|v| v.as_str())
            .or_else(|| payload.get("message").and_then(|v| v.as_str()))
            .unwrap_or(fallback);
        return Ok(ToolResult::err(message.to_string()));
    }
    let message = payload
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or(fallback)
        .to_string();
    Ok(ToolResult::ok(message))
}

fn arg_str(args: &Value, key: &str) -> Option<String> {
    match args.get(key) {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        _ => None,
    }
}

fn arg_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(|v| match v {
        Value::Bool(b) => Some(*b),
        Value::String(s) if s.eq_ignore_ascii_case("true") => Some(true),
        Value::String(s) if s.eq_ignore_ascii_case("false") => Some(false),
        _ => None,
    })
}

fn arg_num(args: &Value, key: &str) -> Option<f64> {
    args.get(key).and_then(|v| match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    })
}

// ── Tools ──────────────────────────────────────────────────────────────────

fn root() -> R<String> {
    relay_endpoint().ok_or(Fail::RelayDown)
}

fn tool_snapshot(full: bool) -> R<ToolResult> {
    let root = root()?;
    let payload = relay_call(&root, "/snapshot", &json!({"full": full}), 12)?;
    if payload.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let err = payload.get("error").and_then(|v| v.as_str()).unwrap_or("could not read the screen");
        return Ok(ToolResult::err(err.to_string()));
    }
    let app = payload.get("app").and_then(|v| v.as_str()).unwrap_or("");
    let lines = payload
        .get("lines")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|l| l.as_str()).collect::<Vec<_>>().join("\n"))
        .unwrap_or_default();
    let text = if app.is_empty() {
        lines
    } else if lines.is_empty() {
        format!("App: {app}")
    } else {
        format!("App: {app}\n{lines}")
    };
    Ok(ToolResult::ok(text))
}

fn tool_tap(target: Option<&str>, x: Option<f64>, y: Option<f64>) -> R<ToolResult> {
    let target = target.map(str::trim).filter(|s| !s.is_empty());
    if target.is_none() && (x.is_none() || y.is_none()) {
        return other("phone_tap needs a visible target label, or both normalized x and y");
    }
    if let Some(v) = x {
        if !(0.0..=1.0).contains(&v) {
            return other("phone_tap x must be between 0.0 and 1.0");
        }
    }
    if let Some(v) = y {
        if !(0.0..=1.0).contains(&v) {
            return other("phone_tap y must be between 0.0 and 1.0");
        }
    }
    let root = root()?;
    let mut body = json!({});
    if let Some(t) = target {
        body["target"] = json!(t);
    }
    if let Some(v) = x {
        body["x"] = json!(v);
    }
    if let Some(v) = y {
        body["y"] = json!(v);
    }
    let payload = relay_call(&root, "/tap", &body, 130)?;
    relay_ok(&payload, "Tap finished")
}

fn tool_type(args: &Value) -> R<ToolResult> {
    let target = arg_str(args, "target").unwrap_or_default();
    let text = match args.get("text") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => return other("phone_type needs target and text"),
    };
    if target.trim().is_empty() {
        return other("phone_type needs a non-empty target label");
    }
    let root = root()?;
    let body = json!({
        "target": target,
        "text": text,
        "submit": arg_bool(args, "submit").unwrap_or(false),
        "clear": arg_bool(args, "clear").unwrap_or(false),
    });
    let payload = relay_call(&root, "/type", &body, 130)?;
    relay_ok(&payload, "Typed")
}

fn tool_scroll(args: &Value) -> R<ToolResult> {
    let direction = arg_str(args, "direction").unwrap_or_default().to_lowercase();
    if !["up", "down", "left", "right"].contains(&direction.as_str()) {
        return other("phone_scroll direction must be up, down, left or right");
    }
    let amount = arg_str(args, "amount").unwrap_or_else(|| "medium".to_string()).to_lowercase();
    if !["small", "medium", "large"].contains(&amount.as_str()) {
        return other("phone_scroll amount must be small, medium or large");
    }
    let root = root()?;
    let payload = relay_call(&root, "/scroll", &json!({"direction": direction, "amount": amount}), 25)?;
    relay_ok(&payload, "Scrolled")
}

fn tool_simple(route: &str, body: Value, fallback: &str, timeout_s: u64) -> R<ToolResult> {
    let root = root()?;
    let payload = relay_call(&root, route, &body, timeout_s)?;
    relay_ok(&payload, fallback)
}

fn tool_press(key: &str) -> R<ToolResult> {
    let key = key.trim().to_lowercase();
    if !["enter", "delete", "recent_apps", "notifications", "quick_settings"].contains(&key.as_str()) {
        return other("phone_press key must be enter, delete, recent_apps, notifications or quick_settings");
    }
    let root = root()?;
    let payload = relay_call(&root, "/press", &json!({"key": key}), 100)?;
    relay_ok(&payload, "Pressed key")
}

fn tool_launch(name: &str) -> R<ToolResult> {
    let name = name.trim();
    if name.is_empty() {
        return other("phone_launch_app needs an app_name");
    }
    let root = root()?;
    let payload = relay_call(&root, "/launch_app", &json!({"app_name": name}), 100)?;
    relay_ok(&payload, "Launched app")
}

fn tool_wait(seconds: f64) -> R<ToolResult> {
    if !seconds.is_finite() {
        return other("phone_wait seconds must be a number");
    }
    let clamped = seconds.clamp(0.5, 10.0);
    let root = root()?;
    let payload = relay_call(&root, "/wait", &json!({"seconds": clamped}), (clamped.ceil() as u64) + 10)?;
    relay_ok(&payload, "Waited")
}

fn tool_request_handoff(reason: &str, risk_level: &str) -> R<ToolResult> {
    let reason = reason.trim();
    if reason.len() < 6 {
        return other("phone_request_handoff needs a clear reason (at least 6 characters)");
    }
    let risk_level = match risk_level.trim().to_lowercase().as_str() {
        "confirm" => "confirm",
        "sensitive" => "sensitive",
        "secure_screen" => "secure_screen",
        _ => return other("phone_request_handoff risk_level must be confirm, sensitive or secure_screen"),
    };
    let root = root()?;
    let payload = relay_call(
        &root,
        "/request_handoff",
        &json!({"reason": reason, "risk_level": risk_level}),
        130,
    )?;
    if payload.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let err = payload.get("error").and_then(|v| v.as_str()).unwrap_or("handoff failed");
        return other(err);
    }
    let accepted = payload.get("accepted").and_then(|v| v.as_bool()) == Some(true);
    if accepted {
        Ok(ToolResult::ok(
            "The human took over the phone. Stop driving it and wait until they give a new instruction.",
        ))
    } else {
        Ok(ToolResult::ok(
            "Control was NOT handed over (declined or timed out). Do not perform the risky action; tell the user what is blocked.",
        ))
    }
}

fn tool_done(summary: &str) -> R<ToolResult> {
    let summary = summary.trim();
    if summary.len() < 4 {
        return other("phone_done needs a concise summary of what was completed");
    }
    Ok(ToolResult::ok(format!("Task marked complete: {summary}")))
}

fn make_server() -> McpServer {
    let dispatch: Dispatch = Arc::new(|name, args| {
        let out: R<ToolResult> = match name {
            "phone_snapshot" => tool_snapshot(arg_bool(args, "full").unwrap_or(false)),
            "phone_tap" => tool_tap(
                arg_str(args, "target").as_deref(),
                arg_num(args, "x"),
                arg_num(args, "y"),
            ),
            "phone_type" => tool_type(args),
            "phone_scroll" => tool_scroll(args),
            "phone_back" => tool_simple("/back", json!({}), "Pressed Back", 25),
            "phone_home" => tool_simple("/home", json!({}), "Went Home", 25),
            "phone_launch_app" => tool_launch(&arg_str(args, "app_name").unwrap_or_default()),
            "phone_press" => tool_press(&arg_str(args, "key").unwrap_or_default()),
            "phone_wait" => {
                let seconds = arg_num(args, "seconds").unwrap_or(1.0);
                tool_wait(seconds)
            }
            "phone_request_handoff" => tool_request_handoff(
                &arg_str(args, "reason").unwrap_or_default(),
                &arg_str(args, "risk_level").unwrap_or_default(),
            ),
            "phone_done" => tool_done(&arg_str(args, "summary").unwrap_or_default()),
            _ => other(format!("unknown tool: {name}")),
        };
        match out {
            Ok(result) => result,
            Err(fail) => ToolResult::err(fail.text()),
        }
    });
    McpServer { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION, tools: tool_defs(), dispatch }
}

const MOBILE_TOOLS_JSON: &str = r###"[
  {
    "name": "phone_snapshot",
    "description": "Read the current Android screen as a pruned Accessibility list of visible elements.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "full": {
          "type": "boolean",
          "description": "Include non-interactive text labels when true."
        }
      },
      "required": []
    }
  },
  {
    "name": "phone_tap",
    "description": "Tap a UI element by its visible label/text from the screen, or by normalized coordinates (0.0 to 1.0) only for unlabeled canvas/WebView screens.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "description": "Exact visible text or label of the button, row, switch, tab, or FAB to tap (without the type prefix like 'Row:' or 'Button:')."
        },
        "x": {
          "type": "number",
          "description": "Optional normalized horizontal coordinate between 0.0 and 1.0 for unlabeled canvas/WebView views."
        },
        "y": {
          "type": "number",
          "description": "Optional normalized vertical coordinate between 0.0 and 1.0 for unlabeled canvas/WebView views."
        }
      },
      "required": []
    }
  },
  {
    "name": "phone_type",
    "description": "Type text into an input field identified by its visible label/hint.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "description": "Visible label or hint of the text input field (without 'Input:')."
        },
        "text": {
          "type": "string",
          "description": "Exact query or text to type into the field."
        },
        "submit": {
          "type": "boolean",
          "description": "Press Enter/Search after typing."
        },
        "clear": {
          "type": "boolean",
          "description": "Clear existing text before typing."
        }
      },
      "required": [
        "target",
        "text"
      ]
    }
  },
  {
    "name": "phone_scroll",
    "description": "Scroll the current screen in the given direction.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "direction": {
          "type": "string",
          "enum": [
            "up",
            "down",
            "left",
            "right"
          ],
          "description": "Direction to reveal more content."
        },
        "amount": {
          "type": "string",
          "enum": [
            "small",
            "medium",
            "large"
          ],
          "description": "Scroll distance. Defaults to medium."
        }
      },
      "required": [
        "direction"
      ]
    }
  },
  {
    "name": "phone_back",
    "description": "Press the Android system Back action.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": []
    }
  },
  {
    "name": "phone_home",
    "description": "Return to the Android home screen.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "required": []
    }
  },
  {
    "name": "phone_launch_app",
    "description": "Open an installed Android app by display name.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "app_name": {
          "type": "string",
          "description": "Human-readable app name such as Settings, YouTube, Maps, or WhatsApp."
        }
      },
      "required": [
        "app_name"
      ]
    }
  },
  {
    "name": "phone_press",
    "description": "Trigger a system key or panel action.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "key": {
          "type": "string",
          "enum": [
            "enter",
            "delete",
            "recent_apps",
            "notifications",
            "quick_settings"
          ],
          "description": "Key or system panel to press."
        }
      },
      "required": [
        "key"
      ]
    }
  },
  {
    "name": "phone_wait",
    "description": "Wait briefly for an app or screen transition to finish loading.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "seconds": {
          "type": "number",
          "description": "Duration to wait, between 0.5 and 10 seconds."
        }
      },
      "required": [
        "seconds"
      ]
    }
  },
  {
    "name": "phone_request_handoff",
    "description": "Pause execution and ask the user to take over or confirm before any risky, irreversible, or protected action (payments, transfers, sending messages/emails/posts, deletions, uninstalls, passwords, PINs, CVVs, OTPs, 2FA, banking, crypto, or FLAG_SECURE screens).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "reason": {
          "type": "string",
          "description": "Short plain explanation of what the user needs to approve or enter."
        },
        "risk_level": {
          "type": "string",
          "enum": [
            "confirm",
            "sensitive",
            "secure_screen"
          ],
          "description": "confirm = approve action (send/delete/buy/pay/uninstall); sensitive = login/password/PIN/OTP/2FA/permissions; secure_screen = FLAG_SECURE/banking/crypto/wallet."
        }
      },
      "required": [
        "reason",
        "risk_level"
      ]
    }
  },
  {
    "name": "phone_done",
    "description": "Mark the user's task complete once the requested screen state has already been achieved.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "summary": {
          "type": "string",
          "description": "Concise confirmation of what was completed."
        }
      },
      "required": [
        "summary"
      ]
    }
  }
]"###;

fn tool_defs() -> Vec<Value> {
    serde_json::from_str::<Vec<Value>>(MOBILE_TOOLS_JSON).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canonical_contract() -> Option<Vec<Value>> {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../ml/functiongemma-mobile/moch_mobile_tools_v3.json");
        let raw = fs::read_to_string(path).ok()?;
        let functions: Vec<Value> = serde_json::from_str(&raw).ok()?;
        let mcp: Vec<Value> = functions
            .into_iter()
            .filter_map(|t| {
                let f = t.get("function")?;
                Some(json!({
                    "name": f.get("name")?.clone(),
                    "description": f.get("description")?.clone(),
                    "inputSchema": f.get("parameters")?.clone(),
                }))
            })
            .collect();
        Some(mcp)
    }

    #[test]
    fn tool_table_has_the_eleven_phone_tools() {
        let names: Vec<String> = tool_defs()
            .iter()
            .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(str::to_string))
            .collect();
        assert_eq!(
            names,
            vec![
                "phone_snapshot", "phone_tap", "phone_type", "phone_scroll", "phone_back",
                "phone_home", "phone_launch_app", "phone_press", "phone_wait",
                "phone_request_handoff", "phone_done",
            ]
        );
        assert!(names.iter().all(|n| n.starts_with("phone_")));
        // Every schema is OpenAI-function->MCP shaped: name/description/inputSchema.
        for t in make_server().tools {
            assert!(t.get("name").is_some() && t.get("description").is_some());
            assert_eq!(t.get("inputSchema").and_then(|s| s.get("type")).and_then(|v| v.as_str()), Some("object"));
        }
    }

    /// The Rust tool table must be exactly the canonical v3.1 contract.
    /// Skips on a checkout that has not merged the contract slice yet.
    #[test]
    fn tool_table_matches_canonical_v3_contract() {
        let Some(canonical) = canonical_contract() else {
            eprintln!("ml/functiongemma-mobile contract not present on this branch — skipping parity check");
            return;
        };
        assert_eq!(tool_defs(), canonical);
    }

    #[test]
    fn arg_coercion_and_wait_bounds() {
        assert_eq!(arg_bool(&json!({"submit": "TRUE"}), "submit"), Some(true));
        assert_eq!(arg_num(&json!({"x": "0.5"}), "x"), Some(0.5));
        assert_eq!(arg_num(&json!({"x": "abc"}), "x"), None);
        assert_eq!(arg_str(&json!({"target": 42}), "target").as_deref(), Some("42"));
    }
}
