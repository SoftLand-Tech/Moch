//! Shared core for Moch's host-side MCP servers (streamable HTTP on loopback).
//!
//! Why a core: `moch-browser` and the phone/device server are the same shape —
//! a token-gated loopback listener that speaks just enough MCP
//! (`initialize` / `ping` / `tools/list` / `tools/call`) for EVERY thinker
//! (Hermes, OpenCode, whatever comes next) to use one phone capability through
//! ONE implementation. A server supplies its tool table and a dispatcher;
//! this module owns the wire.
//!
//! Auth: the token is the FIRST PATH SEGMENT (`/<token>/…`), the same
//! convention as the CDP relay (`CdpRelay.kt`). Loopback TCP is reachable by
//! every other app on the phone, so an unauthenticated port is an open door —
//! the first `moch-browser` server was exactly that, which was tolerable for
//! "open a web page" and unacceptable for anything that taps on the user's
//! screen. The token is compared in constant time and never logged.
//!
//! What is deliberately NOT implemented: the GET SSE stream and session ids
//! (`Mcp-Session-Id`). Clients MAY open them; the spec lets a server answer
//! 405 and every MCP client shipped to a thinker so far handles that. Each
//! request is one POST → one JSON response, `Connection: close`.

use base64::Engine;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;

/// Echoed back when the client does not name a version (spec baseline).
pub const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";
/// A tools/call body larger than this is refused before it is buffered.
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 32 * 1024;

/// What one tool call produced.
pub struct ToolResult {
    pub text: String,
    pub is_error: bool,
    /// PNG bytes attached as an MCP image content block after the text.
    pub image_png: Option<Vec<u8>>,
}

impl ToolResult {
    pub fn ok(text: impl Into<String>) -> Self {
        Self { text: text.into(), is_error: false, image_png: None }
    }

    pub fn err(text: impl Into<String>) -> Self {
        Self { text: text.into(), is_error: true, image_png: None }
    }

    pub fn image(text: impl Into<String>, png: Vec<u8>) -> Self {
        Self { text: text.into(), is_error: false, image_png: Some(png) }
    }

    fn to_content(&self) -> Value {
        let mut content = vec![json!({"type": "text", "text": self.text})];
        if let Some(png) = &self.image_png {
            content.push(json!({
                "type": "image",
                "data": base64::engine::general_purpose::STANDARD.encode(png),
                "mimeType": "image/png",
            }));
        }
        Value::Array(content)
    }
}

/// Handles `tools/call` for one tool name; returns the tool's answer.
pub type Dispatch = Arc<dyn Fn(&str, &Value) -> ToolResult + Send + Sync>;

/// One MCP server: identity, the tool table and the call dispatcher.
pub struct McpServer {
    pub name: &'static str,
    pub version: &'static str,
    /// `tools/list` output: one inputSchema object per tool.
    pub tools: Vec<Value>,
    pub dispatch: Dispatch,
}

/// True when `path` is exactly `/<token>` or anything under `/<token>/`.
///
/// Constant-time on the token: the XOR of every expected byte is folded into
/// one accumulator before the single decision, so a caller cannot learn the
/// token byte by byte from response timing. Query strings and fragments are
/// ignored (some clients append `?session=` style parameters).
pub fn path_authorizes(path: &str, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    let path = path.split(['?', '#']).next().unwrap_or("");
    let (pb, tb) = (path.as_bytes(), token.as_bytes());
    if pb.len() < tb.len() + 1 || pb[0] != b'/' {
        return false;
    }
    let mut diff: u8 = 0;
    for (i, expected) in tb.iter().enumerate() {
        diff |= pb[i + 1] ^ expected;
    }
    if diff != 0 {
        return false;
    }
    // Every byte compared so far is ASCII, so this is a char boundary.
    let after = &path[tb.len() + 1..];
    after.is_empty() || after.starts_with('/')
}

/// The JSON-RPC answer for one request body: `(response, http status)`.
///
/// `(None, 202)` is the spec's "notification, nothing to say". Batch arrays
/// are refused rather than half-handled: no thinker client sends them, and a
/// wrong batch reply is worse than a clear error.
pub fn handle_jsonrpc(server: &McpServer, payload: &[u8]) -> (Option<Value>, u16) {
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
    // A request without an id is a notification: act if it matters, never answer.
    if msg.get("id").is_none() {
        return (None, 202);
    }
    let params = msg.get("params").cloned().unwrap_or(json!({}));
    let reply = |result: Value| (Some(json!({"jsonrpc": "2.0", "id": rid, "result": result})), 200);
    let error = |code: i64, message: String| {
        (Some(json!({"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}})), 200)
    };
    match method {
        "initialize" => {
            // Echo the client's version: this server uses nothing version-specific,
            // and answering with a different one makes strict clients re-handshake.
            let requested = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .unwrap_or(DEFAULT_PROTOCOL_VERSION);
            reply(json!({
                "protocolVersion": requested,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": server.name, "version": server.version},
            }))
        }
        "ping" => reply(json!({})),
        "tools/list" => reply(json!({"tools": server.tools})),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if !server.tools.iter().any(|t| t.get("name").and_then(|v| v.as_str()) == Some(name)) {
                let available = server
                    .tools
                    .iter()
                    .filter_map(|t| t.get("name").and_then(|v| v.as_str()))
                    .collect::<Vec<_>>()
                    .join(", ");
                return error(
                    -32602,
                    format!("unknown tool: {name} — available tools: {available}"),
                );
            }
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let out = (server.dispatch)(name, &args);
            reply(json!({"content": out.to_content(), "isError": out.is_error}))
        }
        other => error(-32601, format!("method not found: {other}")),
    }
}

fn respond(stream: &mut TcpStream, status: u16, reason: &str, content_type: &str, body: Option<&[u8]>) {
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.map_or(0, |b| b.len())
    );
    let _ = stream.write_all(head.as_bytes());
    if let Some(b) = body {
        let _ = stream.write_all(b);
    }
    let _ = stream.flush();
}

/// Serve one accepted connection. Never panics on malformed input: every
/// early return still sends a status line so a client sees a real error.
fn serve_client(mut stream: TcpStream, server: Arc<McpServer>, token: &str) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));

    let mut content_length: usize = 0;
    let mut header_bytes = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() {
            return;
        }
        header_bytes += line.len();
        if line.trim().is_empty() || header_bytes > MAX_HEADER_BYTES {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
        }
    }
    // The body is read BEFORE any verdict, including a refusal: closing with
    // unread request bytes makes the kernel reset the connection, and a client
    // then reports "connection reset" instead of the 403/413 it was sent.
    let mut body = Vec::new();
    let body_too_large = content_length > MAX_BODY_BYTES;
    let mut remaining = content_length.min(MAX_BODY_BYTES + 1);
    let mut chunk = [0u8; 8192];
    while remaining > 0 {
        let want = remaining.min(chunk.len());
        match reader.read(&mut chunk[..want]) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                body.extend_from_slice(&chunk[..n]);
                remaining -= n;
            }
        }
    }

    if method != "POST" {
        // Also the spec's answer to GET (SSE) and DELETE (session end) when the
        // server offers neither.
        respond(&mut stream, 405, "Method Not Allowed", "text/plain", Some(b"POST-only MCP server\n"));
        return;
    }
    if body_too_large {
        respond(&mut stream, 413, "Payload Too Large", "application/json", Some(br#"{"error":"request body too large"}"#));
        return;
    }
    if !path_authorizes(path, token) {
        respond(&mut stream, 403, "Forbidden", "application/json", Some(br#"{"error":"forbidden"}"#));
        return;
    }
    let (response, status) = handle_jsonrpc(&server, &body);
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        _ => "Error",
    };
    match response {
        Some(value) => {
            let out = value.to_string();
            respond(&mut stream, status, reason, "application/json", Some(out.as_bytes()));
        }
        None => respond(&mut stream, status, reason, "text/plain", None),
    }
}

/// Accept loop for `listener`; one thread per connection. Runs until the
/// process ends (the servers are process-lifetime, like the relay).
pub fn serve(listener: TcpListener, server: Arc<McpServer>, token: String) {
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let server = Arc::clone(&server);
            let token = token.clone();
            std::thread::spawn(move || serve_client(stream, server, &token));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_server() -> McpServer {
        let dispatch: Dispatch = Arc::new(|name, args| match name {
            "echo" => ToolResult::ok(format!("echo:{}", args.get("text").and_then(|v| v.as_str()).unwrap_or(""))),
            "boom" => ToolResult::err("it broke"),
            "pic" => ToolResult::image("a picture", vec![1, 2, 3]),
            _ => ToolResult::err("unreachable"),
        });
        McpServer {
            name: "test-server",
            version: "0.0.1",
            tools: vec![
                json!({"name": "echo", "description": "echo", "inputSchema": {"type": "object"}}),
                json!({"name": "boom", "description": "boom", "inputSchema": {"type": "object"}}),
                json!({"name": "pic", "description": "pic", "inputSchema": {"type": "object"}}),
            ],
            dispatch,
        }
    }

    fn call(server: &McpServer, body: Value) -> (Value, u16) {
        let (resp, status) = handle_jsonrpc(server, body.to_string().as_bytes());
        (resp.unwrap_or(Value::Null), status)
    }

    #[test]
    fn path_needs_the_exact_token_as_first_segment() {
        assert!(path_authorizes("/tok", "tok"));
        assert!(path_authorizes("/tok/mcp", "tok"));
        assert!(path_authorizes("/tok/mcp?x=1#frag", "tok"));
        assert!(!path_authorizes("/tok", ""), "an empty token authorizes nothing");
        assert!(!path_authorizes("/toke/mcp", "tok"), "a token prefix is not the token");
        assert!(!path_authorizes("/tokx", "tok"));
        assert!(!path_authorizes("/other/tok", "tok"), "the token must be the first segment");
        assert!(!path_authorizes("/mcptok", "tok"));
        assert!(!path_authorizes("tok", "tok"), "no leading slash");
        assert!(!path_authorizes("/", "tok"));
        assert!(!path_authorizes("/tok/", "/"), "the separator is never part of the token");
    }

    #[test]
    fn initialize_echoes_the_client_protocol_version() {
        let s = test_server();
        let (v, status) = call(&s, json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-06-18","capabilities":{}}}));
        assert_eq!(status, 200);
        assert_eq!(v["result"]["protocolVersion"], "2026-06-18");
        assert_eq!(v["result"]["serverInfo"]["name"], "test-server");
        assert_eq!(v["result"]["capabilities"]["tools"]["listChanged"], false);

        let (v, _) = call(&s, json!({"jsonrpc":"2.0","id":1,"method":"initialize"}));
        assert_eq!(v["result"]["protocolVersion"], DEFAULT_PROTOCOL_VERSION);
    }

    #[test]
    fn tools_list_and_call_round_trip() {
        let s = test_server();
        let (v, _) = call(&s, json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}));
        assert_eq!(v["result"]["tools"].as_array().map(|a| a.len()), Some(3));

        let (v, status) = call(&s, json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"}}}));
        let result = &v["result"];
        assert_eq!((status, result["isError"].as_bool(), result["content"][0]["text"].as_str()), (200, Some(false), Some("echo:hi")));

        let (v, _) = call(&s, json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"boom"}}));
        assert_eq!((v["result"]["isError"].as_bool(), v["result"]["content"][0]["text"].as_str()), (Some(true), Some("it broke")));
    }

    #[test]
    fn image_results_carry_a_base64_image_block_after_the_text() {
        let s = test_server();
        let (v, _) = call(&s, json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"pic"}}));
        let content = v["result"]["content"].as_array().expect("content array");
        assert_eq!(content.len(), 2);
        assert_eq!(content[0]["type"], "text");
        assert_eq!((content[1]["type"].as_str(), content[1]["mimeType"].as_str(), content[1]["data"].as_str()),
            (Some("image"), Some("image/png"), Some("AQID")));
    }

    #[test]
    fn notifications_get_no_body_and_unknown_requests_are_errors() {
        let s = test_server();
        let (resp, status) = handle_jsonrpc(&s, br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert_eq!((status, resp.is_none()), (202, true));

        let (v, _) = call(&s, json!({"jsonrpc":"2.0","id":6,"method":"nope"}));
        assert_eq!(v["error"]["code"], -32601);

        let (v, _) = call(&s, json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"ghost"}}));
        assert_eq!(v["error"]["code"], -32602);

        let (v, status) = call(&s, json!({"id":8,"method":"ping"}));
        assert_eq!((status, v["error"]["code"].as_i64()), (400, Some(-32600)));

        let (v, status) = call(&s, json!({"jsonrpc":"2.0","id":9}));
        assert_eq!((status, v["error"]["code"].as_i64()), (400, Some(-32600)));

        let (resp, status) = handle_jsonrpc(&s, b"[{\"jsonrpc\":\"2.0\"}]");
        assert_eq!(status, 400);
        assert!(resp.unwrap()["error"]["code"].as_i64().is_some());

        let (resp, status) = handle_jsonrpc(&s, b"{not json");
        assert_eq!((status, resp.unwrap()["error"]["code"].as_i64()), (400, Some(-32700)));
    }

    #[test]
    fn serve_answers_over_a_real_socket() {
        let s = Arc::new(test_server());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        serve(listener, s, "s3cret".to_string());
        std::thread::sleep(std::time::Duration::from_millis(50));

        let http = |verb: &str, path: &str, body: &str| -> (u16, String) {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            let req = format!("{verb} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n{body}", body.len());
            stream.write_all(req.as_bytes()).unwrap();
            let mut raw = String::new();
            stream.read_to_string(&mut raw).unwrap();
            let status: u16 = raw.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
            let body = raw.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default();
            (status, body)
        };
        let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#;

        let (status, body) = http("POST", "/s3cret/mcp", init);
        assert_eq!((status, body.contains("\"test-server\"")), (200, true));
        let (status, _) = http("POST", "/wrong/mcp", init);
        assert_eq!(status, 403);
        let (status, _) = http("POST", "/mcp", init);
        assert_eq!(status, 403);
        let (status, _) = http("GET", "/s3cret/mcp", "");
        assert_eq!(status, 405);
        let (status, _) = http("POST", "/s3cret", r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert_eq!(status, 202);
        // A refusal must still drain the body: the client reads the status, not a reset.
        let (status, body) = http("POST", "/wrong", r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#);
        assert_eq!((status, body.as_str()), (403, "{\"error\":\"forbidden\"}"));
    }
}
