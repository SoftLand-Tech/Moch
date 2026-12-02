use crate::state::get_config;
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tungstenite::{connect, Message};

const MCP_SERVER_NAME: &str = "moch-browser";
const MCP_SERVER_VERSION: &str = "1.0.0";
const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";
const PREFERRED_PORT: u16 = 9336;
const SNAPSHOT_CHARS: usize = 4000;
const NAV_WAIT_S: u64 = 8;
const HANDOFF_WAIT_S: u64 = 90;

const RELAY_DOWN_TEXT: &str = "The Moch browser relay is not running — there is no browser to drive right now. Ask the user to open the Browser screen in Moch once (drawer → Browser), then retry.";

static MCP_PORT: OnceLock<Mutex<u16>> = OnceLock::new();

fn mcp_port_lock() -> &'static Mutex<u16> {
    MCP_PORT.get_or_init(|| Mutex::new(0))
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

pub fn relay_endpoint() -> Option<String> {
    if let Ok(env) = std::env::var("BROWSER_CDP_URL") {
        let trimmed = env.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.trim_end_matches('/').to_string());
        }
    }
    let cfg = get_config().ok()?;
    let path = cfg.hermes_home.join("browser").join("relay.json");
    let raw = fs::read_to_string(path).ok()?;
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
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("unsupported url: {url}"))?;
    let (host_port, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (host, port) = match host_port.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse::<u16>().map_err(|_| "bad port")?),
        None => (host_port.to_string(), 80),
    };
    Ok((host, port, path.to_string()))
}

fn http_request(root: &str, path: &str, verb: &str, timeout_s: u64) -> Result<(u16, String), String> {
    let full = format!("{root}{path}");
    let (host, port, req_path) = parse_http_url(&full)?;
    let addr = format!("{host}:{port}");
    let mut stream = TcpStream::connect_timeout(
        &addr.parse().map_err(|e| format!("addr: {e}"))?,
        Duration::from_secs(timeout_s.min(10)),
    )
    .map_err(|e| format!("connect {addr}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(timeout_s)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let req = format!(
        "{verb} {req_path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write: {e}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("read: {e}"))?;
    let text = String::from_utf8_lossy(&raw);
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return Err("malformed HTTP response".to_string());
    };
    let status_line = head.lines().next().unwrap_or("");
    let code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    Ok((code, body.to_string()))
}

fn relay_lifecycle(root: &str, path: &str) -> Result<(u16, String), String> {
    let (code, body) = http_request(root, path, "PUT", 10)?;
    if code != 405 {
        return Ok((code, body));
    }
    http_request(root, path, "GET", 10)
}

fn active_page(root: &str) -> Result<Option<Value>, String> {
    let (status, body) = http_request(root, "/json/list", "GET", 10)?;
    if status != 200 {
        return Err(format!("/json/list returned HTTP {status}"));
    }
    let pages: Value =
        serde_json::from_str(&body).map_err(|e| format!("/json/list returned non-JSON: {e}"))?;
    if let Some(arr) = pages.as_array() {
        for p in arr {
            if p.get("id").and_then(|v| v.as_str()).is_some() {
                return Ok(Some(p.clone()));
            }
        }
    }
    Ok(None)
}

struct CdpWs {
    socket: tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl CdpWs {
    fn open(root: &str, target_id: &str) -> Result<Self, String> {
        let ws_root = if let Some(rest) = root.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            return Err("invalid relay root".to_string());
        };
        let url = format!("{ws_root}/devtools/page/{}", percent_encode(target_id));
        let (mut socket, _) =
            connect(url.as_str()).map_err(|e| format!("cdp ws connect: {e}"))?;
        if let tungstenite::stream::MaybeTlsStream::Plain(ref s) = socket.get_ref() {
            let _ = s.set_read_timeout(Some(Duration::from_secs(10)));
            let _ = s.set_write_timeout(Some(Duration::from_secs(10)));
        }
        let _ = &mut socket;
        Ok(Self { socket, next_id: 0 })
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        let mid = self.next_id;
        let payload = json!({
            "id": mid,
            "method": method,
            "params": params
        })
        .to_string();
        self.socket
            .send(Message::Text(payload.into()))
            .map_err(|e| format!("cdp send: {e}"))?;
        loop {
            let msg = self
                .socket
                .read()
                .map_err(|e| format!("cdp read: {e}"))?;
            match msg {
                Message::Text(txt) => {
                    if let Ok(data) = serde_json::from_str::<Value>(&txt) {
                        if data.get("id").and_then(|v| v.as_u64()) == Some(mid) {
                            if let Some(err) = data.get("error") {
                                return Err(format!(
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
                Message::Close(_) => return Err("page websocket closed by relay".to_string()),
                _ => {}
            }
        }
    }

    fn evaluate(&mut self, expression: &str) -> Result<Value, String> {
        let res = self.call(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "returnByValue": true,
                "awaitPromise": false
            }),
        )?;
        if let Some(details) = res.get("exceptionDetails") {
            let txt = details.to_string();
            return Err(format!(
                "page evaluation failed: {}",
                txt.chars().take(200).collect::<String>()
            ));
        }
        Ok(res
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }
}

fn open_ws(root: &str) -> Result<CdpWs, String> {
    let page = active_page(root)?.ok_or_else(|| "no open tab".to_string())?;
    let id = page
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "no open tab".to_string())?;
    CdpWs::open(root, id)
}

fn settle_page(ws: &mut CdpWs) {
    let deadline = Instant::now() + Duration::from_secs(NAV_WAIT_S);
    while Instant::now() < deadline {
        match ws.evaluate("document.readyState") {
            Ok(v) if v.as_str() == Some("complete") => return,
            Err(_) => return,
            _ => std::thread::sleep(Duration::from_millis(400)),
        }
    }
}

fn tool_navigate(url: &str) -> (String, bool) {
    let u = url.trim();
    if u.is_empty() {
        return ("url is required".to_string(), true);
    }
    let Some(root) = relay_endpoint() else {
        return (RELAY_DOWN_TEXT.to_string(), true);
    };
    let page = match active_page(&root) {
        Ok(Some(p)) => p,
        Ok(None) => {
            let path = format!("/json/new?url={}", percent_encode(u));
            match relay_lifecycle(&root, &path) {
                Ok((st, body)) if st >= 400 => {
                    return (
                        format!(
                            "opening a tab failed (HTTP {st}): {}",
                            body.trim().chars().take(160).collect::<String>()
                        ),
                        true,
                    );
                }
                Err(e) => return (format!("navigate failed: {e}"), true),
                Ok(_) => {}
            }
            match active_page(&root) {
                Ok(Some(p)) => p,
                Ok(None) => {
                    return (
                        "the tab was requested but the relay lists no page target yet".to_string(),
                        true,
                    );
                }
                Err(e) => return (format!("navigate failed: {e}"), true),
            }
        }
        Err(e) => return (format!("navigate failed: {e}"), true),
    };
    let target_id = page.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let mut ws = match CdpWs::open(&root, target_id) {
        Ok(w) => w,
        Err(e) => return (format!("navigate failed: {e}"), true),
    };
    if let Err(e) = ws.call("Page.enable", json!({})) {
        return (format!("navigate failed: {e}"), true);
    }
    if let Err(e) = ws.call("Page.navigate", json!({ "url": u })) {
        return (format!("navigate failed: {e}"), true);
    }
    settle_page(&mut ws);
    let info = ws
        .evaluate("({title: document.title, url: location.href})")
        .unwrap_or(json!({}));
    let final_url = info.get("url").and_then(|v| v.as_str()).unwrap_or(u);
    let title = info.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let suffix = if title.is_empty() {
        String::new()
    } else {
        format!(" — “{title}”")
    };
    (format!("Navigated to {final_url}{suffix}"), false)
}

fn tool_snapshot() -> (String, bool) {
    let Some(root) = relay_endpoint() else {
        return (RELAY_DOWN_TEXT.to_string(), true);
    };
    let mut ws = match open_ws(&root) {
        Ok(w) => w,
        Err(e) => return (format!("snapshot failed: {e}"), true),
    };
    let expr = format!(
        "({{title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').slice(0, {SNAPSHOT_CHARS})}})"
    );
    match ws.evaluate(&expr) {
        Ok(info) => {
            let title = info.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled");
            let url = info.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let text = info.get("text").and_then(|v| v.as_str()).unwrap_or("");
            (format!("{title}\n{url}\n\n{text}"), false)
        }
        Err(e) => (format!("snapshot failed: {e}"), true),
    }
}

fn tool_click(selector: &str, text: &str) -> (String, bool) {
    if selector.trim().is_empty() {
        return ("selector is required".to_string(), true);
    }
    let Some(root) = relay_endpoint() else {
        return (RELAY_DOWN_TEXT.to_string(), true);
    };
    let sel_lit = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string());
    let text_filter = if !text.is_empty() {
        let t_lit = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string());
        format!(" && (el.innerText || '').includes({t_lit})")
    } else {
        String::new()
    };
    let js = format!(
        "(() => {{\
         const els = Array.from(document.querySelectorAll({sel_lit}))\
         .filter(el => el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length){text_filter});\
         if (!els.length) return {{ok: false, error: 'no visible element matches'}};\
         const el = els[0];\
         el.scrollIntoView({{block: 'center'}});\
         el.click();\
         return {{ok: true, tag: el.tagName.toLowerCase(), text: ((el.innerText || el.value || '') + '').trim().slice(0, 120)}};\
         }})()"
    );
    let mut ws = match open_ws(&root) {
        Ok(w) => w,
        Err(e) => return (format!("click failed: {e}"), true),
    };
    match ws.evaluate(&js) {
        Ok(out) => {
            if !out.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                let err = out
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("the click did not land");
                return (err.to_string(), true);
            }
            let tag = out.get("tag").and_then(|v| v.as_str()).unwrap_or("element");
            let txt = out.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let suffix = if txt.is_empty() {
                String::new()
            } else {
                format!(" “{txt}”")
            };
            (format!("Clicked {tag}{suffix}"), false)
        }
        Err(e) => (format!("click failed: {e}"), true),
    }
}

fn tool_type(selector: &str, text: &str, submit: bool) -> (String, bool) {
    if selector.trim().is_empty() {
        return ("selector is required".to_string(), true);
    }
    let Some(root) = relay_endpoint() else {
        return (RELAY_DOWN_TEXT.to_string(), true);
    };
    let sel_lit = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string());
    let txt_lit = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string());
    let sub_lit = if submit { "true" } else { "false" };
    let js = format!(
        "(() => {{\
         const el = document.querySelector({sel_lit});\
         if (!el) return {{ok: false, error: 'no element matches the selector'}};\
         el.focus();\
         const proto = (el instanceof HTMLTextAreaElement) ? HTMLTextAreaElement.prototype\
         : ((el instanceof HTMLInputElement) ? HTMLInputElement.prototype : null);\
         if (proto) {{\
         Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, {txt_lit});\
         }} else {{ el.textContent = {txt_lit}; }}\
         el.dispatchEvent(new Event('input', {{bubbles: true}}));\
         el.dispatchEvent(new Event('change', {{bubbles: true}}));\
         let submitted = {sub_lit};\
         if (submitted) {{\
         const form = el.form || el.closest('form');\
         if (form && typeof form.requestSubmit === 'function') form.requestSubmit();\
         else el.dispatchEvent(new KeyboardEvent('keydown', {{key: 'Enter', code: 'Enter', bubbles: true}}));\
         }}\
         return {{ok: true, submitted}};\
         }})()"
    );
    let mut ws = match open_ws(&root) {
        Ok(w) => w,
        Err(e) => return (format!("type failed: {e}"), true),
    };
    match ws.evaluate(&js) {
        Ok(out) => {
            if !out.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                let err = out
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("the typing did not land");
                return (err.to_string(), true);
            }
            let submitted = out.get("submitted").and_then(|v| v.as_bool()).unwrap_or(false);
            if submitted {
                (format!("Typed into {selector} and submitted"), false)
            } else {
                (format!("Typed into {selector}"), false)
            }
        }
        Err(e) => (format!("type failed: {e}"), true),
    }
}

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
return w.__mochConsole.splice(0, w.__mochConsole.length);\
})()";

fn tool_console() -> (String, bool) {
    let Some(root) = relay_endpoint() else {
        return (RELAY_DOWN_TEXT.to_string(), true);
    };
    let mut ws = match open_ws(&root) {
        Ok(w) => w,
        Err(e) => return (format!("console failed: {e}"), true),
    };
    match ws.evaluate(CONSOLE_TAP_JS) {
        Ok(entries) => {
            let Some(arr) = entries.as_array() else {
                return ("console tap returned unexpected data".to_string(), true);
            };
            if arr.is_empty() {
                return (
                    "No console entries — the tap captures output from the first browser_console call onward.".to_string(),
                    false,
                );
            }
            let lines: Vec<String> = arr
                .iter()
                .filter_map(|e| {
                    let lvl = e.get("level").and_then(|v| v.as_str()).unwrap_or("log");
                    let txt = e.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    Some(format!("[{lvl}] {txt}").trim_end().to_string())
                })
                .collect();
            (lines.join("\n"), false)
        }
        Err(e) => (format!("console failed: {e}"), true),
    }
}

fn tool_request_handoff(reason: &str) -> (String, bool) {
    let text = if reason.trim().is_empty() {
        "Moch needs your help in the browser."
    } else {
        reason.trim()
    };
    let Some(root) = relay_endpoint() else {
        return (RELAY_DOWN_TEXT.to_string(), true);
    };
    let page_url = active_page(&root)
        .ok()
        .flatten()
        .and_then(|p| p.get("url").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    let r_q = percent_encode(&text.chars().take(400).collect::<String>());
    let u_q = percent_encode(&page_url.chars().take(2000).collect::<String>());
    let path = format!("/moch/handoff?reason={r_q}&url={u_q}&timeout_ms={}", HANDOFF_WAIT_S * 1000);
    let (status, body) = match http_request(&root, &path, "GET", HANDOFF_WAIT_S + 5) {
        Ok(v) => v,
        Err(e) => return (format!("handoff request failed: {e} — control was NOT handed over."), true),
    };
    let payload: Value = serde_json::from_str(&body).unwrap_or(json!({}));
    let err = payload.get("error").and_then(|v| v.as_str()).unwrap_or("");
    if status == 200 && payload.get("accepted").and_then(|v| v.as_bool()) == Some(true) {
        return (
            "The human took over the browser. They now own it: stop driving the page and wait until they ask you to continue.".to_string(),
            false,
        );
    }
    if status == 409 {
        if err.contains("already pending") {
            return (
                "Control was NOT handed over — another handoff request is already pending; wait for its outcome.".to_string(),
                false,
            );
        }
        return (
            "The user declined the handoff. Control was NOT handed over — continue only if it is safe, otherwise say what is blocked.".to_string(),
            false,
        );
    }
    if status == 504 {
        return ("The handoff request timed out; control was NOT handed over.".to_string(), true);
    }
    if status == 503 {
        return (
            "The Moch Browser UI is not available right now; control was NOT handed over.".to_string(),
            true,
        );
    }
    (
        format!(
            "handoff failed (HTTP {status}): {} — control was NOT handed over.",
            body.trim().chars().take(160).collect::<String>()
        ),
        true,
    )
}

fn tool_defs() -> Value {
    json!([
        {
            "name": "browser_navigate",
            "description": "Open a URL in the Moch in-app browser (the user's active tab, or a new tab when none is open). Waits briefly for the page to load.",
            "inputSchema": {
                "type": "object",
                "properties": {"url": {"type": "string", "description": "Absolute http(s):// URL to open"}},
                "required": ["url"]
            }
        },
        {
            "name": "browser_snapshot",
            "description": "Read the active tab as text: title, URL and visible page text.",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "browser_click",
            "description": "Click an element in the active tab. `selector` is a CSS selector; pass `text` to click the first visible match whose text contains it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selector": {"type": "string", "description": "CSS selector"},
                    "text": {"type": "string", "description": "Only click matches whose visible text contains this"}
                },
                "required": ["selector"]
            }
        },
        {
            "name": "browser_type",
            "description": "Replace the text of an input/textarea/contenteditable in the active tab (fires input/change events), optionally submitting the form.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selector": {"type": "string", "description": "CSS selector"},
                    "text": {"type": "string", "description": "The text to enter"},
                    "submit": {"type": "boolean", "description": "Submit the enclosing form after typing"}
                },
                "required": ["selector", "text"]
            }
        },
        {
            "name": "browser_console",
            "description": "Console entries (log/warn/error/info + uncaught errors) collected since the tap was installed — the tap begins at this tool's first call.",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "browser_request_handoff",
            "description": "Ask the human to take over the Moch in-app browser for a login wall, CAPTCHA, payment step, or destructive/irreversible confirmation. Shows a Take over prompt and waits (bounded) for the answer. If accepted, the human owns the browser — stop driving it. Declined/timeout means control was not handed over.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "reason": {"type": "string", "description": "Short reason the human is needed"}
                },
                "required": ["reason"]
            }
        }
    ])
}

pub fn handle_jsonrpc(payload: &[u8]) -> (Option<Value>, u16) {
    let msg: Value = match serde_json::from_slice(payload) {
        Ok(v) => v,
        Err(_) => {
            return (
                Some(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "parse error"}})),
                400,
            );
        }
    };
    if !msg.is_object() || msg.get("jsonrpc").and_then(|v| v.as_str()) != Some("2.0") {
        return (
            Some(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32600, "message": "invalid request"}})),
            400,
        );
    }
    let rid = msg.get("id").cloned().unwrap_or(Value::Null);
    let Some(method) = msg.get("method").and_then(|v| v.as_str()) else {
        return (
            Some(json!({"jsonrpc": "2.0", "id": rid, "error": {"code": -32600, "message": "missing method"}})),
            400,
        );
    };
    if method == "initialize" {
        let req_ver = msg
            .get("params")
            .and_then(|p| p.get("protocolVersion"))
            .and_then(|v| v.as_str())
            .unwrap_or(DEFAULT_PROTOCOL_VERSION);
        return (
            Some(json!({
                "jsonrpc": "2.0",
                "id": rid,
                "result": {
                    "protocolVersion": req_ver,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": MCP_SERVER_NAME, "version": MCP_SERVER_VERSION}
                }
            })),
            200,
        );
    }
    if method == "tools/list" {
        return (
            Some(json!({"jsonrpc": "2.0", "id": rid, "result": {"tools": tool_defs()}})),
            200,
        );
    }
    if method == "tools/call" {
        let params = msg.get("params").cloned().unwrap_or(json!({}));
        let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let args = params.get("arguments").cloned().unwrap_or(json!({}));
        let (text, is_error) = match name {
            "browser_navigate" => {
                tool_navigate(args.get("url").and_then(|v| v.as_str()).unwrap_or(""))
            }
            "browser_snapshot" => tool_snapshot(),
            "browser_click" => tool_click(
                args.get("selector").and_then(|v| v.as_str()).unwrap_or(""),
                args.get("text").and_then(|v| v.as_str()).unwrap_or(""),
            ),
            "browser_type" => tool_type(
                args.get("selector").and_then(|v| v.as_str()).unwrap_or(""),
                args.get("text").and_then(|v| v.as_str()).unwrap_or(""),
                args.get("submit").and_then(|v| v.as_bool()).unwrap_or(false),
            ),
            "browser_console" => tool_console(),
            "browser_request_handoff" => {
                tool_request_handoff(args.get("reason").and_then(|v| v.as_str()).unwrap_or(""))
            }
            _ => {
                return (
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": rid,
                        "error": {"code": -32602, "message": format!("unknown tool: {name}")}
                    })),
                    200,
                );
            }
        };
        return (
            Some(json!({
                "jsonrpc": "2.0",
                "id": rid,
                "result": {
                    "content": [{"type": "text", "text": text}],
                    "isError": is_error
                }
            })),
            200,
        );
    }
    if rid.is_null() {
        return (None, 202);
    }
    (
        Some(json!({
            "jsonrpc": "2.0",
            "id": rid,
            "error": {"code": -32601, "message": format!("method not found: {method}")}
        })),
        200,
    )
}

fn serve_mcp_client(mut stream: TcpStream) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }
    let method = request_line.split_whitespace().next().unwrap_or("");
    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0).min(2 * 1024 * 1024);
            }
        }
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        return;
    }
    if method != "POST" {
        let msg = b"GET stream not offered (POST-only MCP server)\n";
        let resp = format!(
            "HTTP/1.1 405 Method Not Allowed\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            msg.len()
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.write_all(msg);
        return;
    }
    let (resp_opt, code) = handle_jsonrpc(&body);
    match resp_opt {
        None => {
            let resp = format!("HTTP/1.1 {code} Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            let _ = stream.write_all(resp.as_bytes());
        }
        Some(val) => {
            let out = val.to_string();
            let resp = format!(
                "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}",
                out.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    }
}

pub fn ensure_started() -> Value {
    let mut port_guard = mcp_port_lock().lock().unwrap();
    if *port_guard > 0 {
        return json!({ "ok": true, "port": *port_guard, "started": false });
    }
    let listener = TcpListener::bind(("127.0.0.1", PREFERRED_PORT))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)));
    let listener = match listener {
        Ok(l) => l,
        Err(e) => return json!({ "ok": false, "error": format!("bind failed: {e}") }),
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    *port_guard = port;
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            std::thread::spawn(move || serve_mcp_client(stream));
        }
    });
    json!({ "ok": true, "port": port, "started": true })
}

pub fn merge_mcp_config(existing_text: Option<&str>, port: u16) -> Result<String, String> {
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
    let mut mcp_obj = cfg
        .get("mcp")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    mcp_obj.insert(
        MCP_SERVER_NAME.to_string(),
        json!({
            "type": "remote",
            "url": format!("http://127.0.0.1:{port}"),
            "enabled": true
        }),
    );
    cfg.insert("mcp".to_string(), Value::Object(mcp_obj));
    serde_json::to_string_pretty(&Value::Object(cfg))
        .map(|s| s + "\n")
        .map_err(|e| e.to_string())
}

pub fn seed_opencode_config(port: u16) -> Value {
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    let oc_dir = cfg
        .linux_dir
        .join("rootfs")
        .join("root")
        .join(".config")
        .join("opencode");
    if let Err(e) = fs::create_dir_all(&oc_dir) {
        return json!({ "ok": false, "error": format!("mkdir failed: {e}") });
    }
    let cfg_path = oc_dir.join("opencode.json");
    let existing = fs::read_to_string(&cfg_path).ok();
    let had_existing = existing.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false);
    let merged = match merge_mcp_config(existing.as_deref(), port) {
        Ok(m) => m,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    if let Err(e) = fs::write(&cfg_path, merged) {
        return json!({ "ok": false, "error": format!("config write failed: {e}") });
    }
    json!({
        "ok": true,
        "path": "/root/.config/opencode/opencode.json",
        "merged": had_existing
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_mcp_config_preserves_existing_and_rejects_corrupt() {
        let out = merge_mcp_config(Some("{\"theme\":\"dark\"}"), 9336).unwrap();
        let val: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(val["theme"], "dark");
        assert_eq!(val["mcp"]["moch-browser"]["url"], "http://127.0.0.1:9336");
        assert!(merge_mcp_config(Some("{broken"), 9336).is_err());
    }
}
