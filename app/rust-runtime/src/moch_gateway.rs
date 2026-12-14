use crate::hermes_sup::{port_accepts, HERMES_PORT};
use serde_json::{json, Value};
use std::fs;
use std::io::{Cursor, ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tungstenite::protocol::{CloseFrame, Role};
use tungstenite::{accept, client, ClientRequestBuilder, Message, WebSocket};

pub const PREFERRED_PORT: u16 = 9120;
pub const WS_PATH: &str = "/api/ws";

const TOKEN_FILENAME: &str = ".moch-gateway-token";
const CLIENT_HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const UPSTREAM_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REQUEST_HEAD_BYTES: usize = 64 * 1024;
/// Any app on the phone can reach this port. Every connection holds a thread
/// for up to the request-head timeout before it is even authenticated, so the
/// count is capped and the upgrade is refused past the cap without a thread.
const MAX_CONNECTIONS: usize = 64;

/// Releases a connection slot when the connection ends, however it ends.
struct ConnGuard(Arc<AtomicUsize>);

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct ProductionState {
    gateway: Option<MochGateway>,
    last_error: Option<String>,
}

static PRODUCTION: OnceLock<Mutex<ProductionState>> = OnceLock::new();

fn production_state() -> &'static Mutex<ProductionState> {
    PRODUCTION.get_or_init(|| {
        Mutex::new(ProductionState {
            gateway: None,
            last_error: None,
        })
    })
}

/// Idempotent. Binds and spawns the accept thread. `hermes_home` is where
/// `.moch-gateway-token` is read from.
pub fn start(hermes_home: &Path) -> Result<u16, String> {
    let mut guard = production_state().lock().unwrap();
    if let Some(ref gw) = guard.gateway {
        return Ok(gw.port());
    }
    match MochGateway::bind_and_start(Some(PREFERRED_PORT), HERMES_PORT, hermes_home.to_path_buf()) {
        Ok(gw) => {
            let bound = gw.port();
            guard.gateway = Some(gw);
            guard.last_error = None;
            Ok(bound)
        }
        Err(err) => {
            guard.last_error = Some(err.clone());
            Err(err)
        }
    }
}

/// Port the production listener is bound to, if started.
pub fn port() -> Option<u16> {
    let guard = production_state().lock().unwrap();
    guard.gateway.as_ref().map(|gw| gw.port())
}

/// Why the last `start` failed, if it did.
pub fn error() -> Option<String> {
    let guard = production_state().lock().unwrap();
    guard.last_error.clone()
}

struct MochGateway {
    port: u16,
}

impl MochGateway {
    fn bind_and_start(
        preferred_port: Option<u16>,
        upstream_port: u16,
        hermes_home: PathBuf,
    ) -> Result<Self, String> {
        let listener = match preferred_port {
            Some(pref) if pref != 0 => {
                TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], pref)))
                    .or_else(|_| TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))))
            }
            _ => TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))),
        }
        .map_err(|e| format!("bind 127.0.0.1: {e}"))?;

        let port = listener
            .local_addr()
            .map_err(|e| format!("local_addr: {e}"))?
            .port();

        eprintln!("[moch-gateway] listening on 127.0.0.1:{port} -> 127.0.0.1:{upstream_port}");

        let active = Arc::new(AtomicUsize::new(0));
        std::thread::spawn(move || {
            for accepted in listener.incoming() {
                match accepted {
                    Ok(mut stream) => {
                        if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                            active.fetch_sub(1, Ordering::SeqCst);
                            send_http_error(
                                &mut stream,
                                "503 Service Unavailable",
                                "too many connections\n",
                            );
                            continue;
                        }
                        let home = hermes_home.clone();
                        let conn_active = Arc::clone(&active);
                        std::thread::spawn(move || {
                            let _slot = ConnGuard(conn_active);
                            handle_connection(stream, port, upstream_port, &home);
                        });
                    }
                    Err(e) => {
                        eprintln!("[moch-gateway] accept error: {e}");
                    }
                }
            }
        });

        Ok(Self { port })
    }

    fn port(&self) -> u16 {
        self.port
    }
}

/// Stream wrapper used to replay the already-read HTTP request head into
/// `tungstenite::accept` and to decouple the blocking reader from the mutex-
/// guarded writer once the WebSocket handshake completes.
struct SplitWsStream {
    prefix: Cursor<Vec<u8>>,
    reader: TcpStream,
    writer: Option<TcpStream>,
}

impl SplitWsStream {
    fn new(prefix: Vec<u8>, reader: TcpStream, writer: TcpStream) -> Self {
        Self {
            prefix: Cursor::new(prefix),
            reader,
            writer: Some(writer),
        }
    }

    fn detach_writer(&mut self) {
        self.writer = None;
    }

    fn reader_ref(&self) -> &TcpStream {
        &self.reader
    }
}

impl Read for SplitWsStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let pos = self.prefix.position() as usize;
        if pos < self.prefix.get_ref().len() {
            return self.prefix.read(buf);
        }
        self.reader.read(buf)
    }
}

impl Write for SplitWsStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self.writer {
            Some(ref mut w) => w.write(buf),
            // After handshake, all writes go through the dedicated WriteOnlyStream
            // so the reader thread never interleaves frames on the TCP socket.
            None => Ok(buf.len()),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self.writer {
            Some(ref mut w) => w.flush(),
            None => Ok(()),
        }
    }
}

struct WriteOnlyStream(TcpStream);

impl Read for WriteOnlyStream {
    fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
        Err(std::io::Error::new(
            ErrorKind::UnexpectedEof,
            "write-only stream",
        ))
    }
}

impl Write for WriteOnlyStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}

struct ParsedRequestHead {
    method: String,
    path: String,
    query: Option<String>,
    headers: Vec<(String, String)>,
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn read_request_head(stream: &mut TcpStream) -> Result<(Vec<u8>, ParsedRequestHead), &'static str> {
    let deadline = Instant::now() + CLIENT_HEAD_TIMEOUT;
    let mut raw = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];

    let head_end = loop {
        if let Some(pos) = find_header_end(&raw) {
            break pos;
        }
        if raw.len() >= MAX_REQUEST_HEAD_BYTES {
            return Err("request head too large");
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("request head timeout");
        }
        let _ = stream.set_read_timeout(Some(remaining));
        match stream.read(&mut chunk) {
            Ok(0) => return Err("eof before request head"),
            Ok(n) => {
                if raw.len() + n > MAX_REQUEST_HEAD_BYTES {
                    return Err("request head too large");
                }
                raw.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => return Err("read error"),
        }
    };

    let head_str = std::str::from_utf8(&raw[..head_end]).map_err(|_| "invalid utf-8")?;
    let mut lines = head_str.split("\r\n");
    let req_line = lines.next().ok_or("missing request line")?;
    let mut parts = req_line.split_ascii_whitespace();
    let method = parts.next().ok_or("missing method")?.to_string();
    let target = parts.next().ok_or("missing target")?;
    let _version = parts.next().ok_or("missing version")?;
    if parts.next().is_some() {
        return Err("malformed request line");
    }

    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), Some(q.to_string())),
        None => (target.to_string(), None),
    };

    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (name, value) = line.split_once(':').ok_or("malformed header")?;
        headers.push((name.trim().to_string(), value.trim().to_string()));
    }

    Ok((
        raw,
        ParsedRequestHead {
            method,
            path,
            query,
            headers,
        },
    ))
}

fn send_http_error(stream: &mut TcpStream, status: &str, body_line: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_line}",
        body_line.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
}

fn percent_decode(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hi = (bytes[i + 1] as char).to_digit(16).ok_or(())?;
            let lo = (bytes[i + 2] as char).to_digit(16).ok_or(())?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn extract_presented_token(head: &ParsedRequestHead) -> Option<String> {
    for (name, val) in &head.headers {
        if name.eq_ignore_ascii_case("x-hermes-session-token") && !val.is_empty() {
            return Some(val.clone());
        }
    }
    let query = head.query.as_deref()?;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if percent_decode(k).as_deref() == Ok("token") {
            if let Ok(decoded) = percent_decode(v) {
                if !decoded.is_empty() {
                    return Some(decoded);
                }
            }
        }
    }
    None
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let len_diff = a.len() ^ b.len();
    let max_len = a.len().max(b.len());
    let mut diff = 0u8;
    for i in 0..max_len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= x ^ y;
    }
    len_diff == 0 && diff == 0
}

fn read_session_token(hermes_home: &Path) -> Option<String> {
    let token_path = hermes_home.join(TOKEN_FILENAME);
    let raw = fs::read_to_string(token_path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// The query the gateway presents to Hermes: the client's own query with any
/// `token` parameter removed and the session token appended.
///
/// Hermes' WebSocket gate reads the credential only from the query, never from
/// the session header, while the app's default dial sends the token as a header
/// and has none in its URL. Forwarding the client's query unchanged would reach
/// Hermes with no credential at all. The client is already authenticated
/// against the same token by the gateway, so the token presented upstream is
/// always the gateway's, never a stray one from the client's query.
fn upstream_query(client_query: Option<&str>, token: &str) -> String {
    let mut out = String::new();
    if let Some(query) = client_query {
        for pair in query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let key = pair.split_once('=').map_or(pair, |(key, _)| key);
            if percent_decode(key).as_deref() == Ok("token") {
                continue;
            }
            if !out.is_empty() {
                out.push('&');
            }
            out.push_str(pair);
        }
    }
    if !out.is_empty() {
        out.push('&');
    }
    out.push_str("token=");
    out.push_str(token);
    out
}

fn connect_upstream(
    upstream_port: u16,
    head: &ParsedRequestHead,
    token: &str,
) -> Result<(WebSocket<SplitWsStream>, TcpStream), String> {
    let url = format!(
        "ws://127.0.0.1:{upstream_port}{WS_PATH}?{}",
        upstream_query(head.query.as_deref(), token)
    );
    let uri: tungstenite::http::Uri = url
        .parse()
        .map_err(|_| "invalid upstream uri".to_string())?;
    let mut builder = ClientRequestBuilder::new(uri).with_header("X-Hermes-Session-Token", token);
    for (name, val) in &head.headers {
        if name.to_ascii_lowercase().starts_with("x-hermes-")
            && !name.eq_ignore_ascii_case("x-hermes-session-token")
        {
            builder = builder.with_header(name, val);
        }
    }

    let addr = SocketAddr::from(([127, 0, 0, 1], upstream_port));
    let deadline = Instant::now() + UPSTREAM_HANDSHAKE_TIMEOUT;
    let stream = TcpStream::connect_timeout(&addr, UPSTREAM_HANDSHAKE_TIMEOUT)
        .map_err(|e| format!("tcp connect: {e}"))?;
    let _ = stream.set_nodelay(true);

    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("upstream handshake timeout".to_string());
    }
    let _ = stream.set_read_timeout(Some(remaining));
    let _ = stream.set_write_timeout(Some(remaining));

    let upstream_r = stream
        .try_clone()
        .map_err(|e| format!("clone upstream reader: {e}"))?;
    let upstream_w_hs = stream
        .try_clone()
        .map_err(|e| format!("clone upstream writer: {e}"))?;
    let split = SplitWsStream::new(Vec::new(), upstream_r, upstream_w_hs);

    let (ws, _) = client(builder, split).map_err(|e| format!("ws handshake: {e}"))?;
    Ok((ws, stream))
}

enum LocalDispatch {
    Forward,
    Handled(Option<String>),
}

fn try_handle_local_request(txt: &str, local_port: u16, upstream_port: u16) -> LocalDispatch {
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(txt) else {
        return LocalDispatch::Forward;
    };
    let Some(method) = map.get("method").and_then(Value::as_str) else {
        return LocalDispatch::Forward;
    };
    if !method.starts_with("moch.gateway.") {
        return LocalDispatch::Forward;
    }

    // Notifications (no id) in the local namespace are dropped without reply.
    let Some(id) = map.get("id").filter(|v| !v.is_null()) else {
        return LocalDispatch::Handled(None);
    };

    let response = match method {
        "moch.gateway.ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "ok": true }
        }),
        "moch.gateway.status" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "ok": true,
                "port": local_port,
                "hermesPort": upstream_port,
                "hermesReady": port_accepts(upstream_port),
            }
        }),
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": "Method not found"
            }
        }),
    };

    LocalDispatch::Handled(Some(response.to_string()))
}

fn initiate_close<S1: Read + Write, S2: Read + Write>(
    closing: &AtomicBool,
    initiator_writer: &Mutex<WebSocket<S1>>,
    peer_writer: &Mutex<WebSocket<S2>>,
    initiator_ctl: &TcpStream,
    peer_ctl: &TcpStream,
    frame: Option<CloseFrame<'static>>,
    echo_to_initiator: bool,
) {
    if closing.swap(true, Ordering::SeqCst) {
        return;
    }
    if echo_to_initiator {
        if let Ok(mut w) = initiator_writer.lock() {
            let _ = w.close(frame.clone());
        }
    }
    if let Ok(mut w) = peer_writer.lock() {
        let _ = w.close(frame);
    }
    let _ = initiator_ctl.shutdown(Shutdown::Both);
    let _ = peer_ctl.shutdown(Shutdown::Both);
}

fn handle_connection(
    mut client_stream: TcpStream,
    local_port: u16,
    upstream_port: u16,
    hermes_home: &Path,
) {
    let _ = client_stream.set_write_timeout(Some(CLIENT_HEAD_TIMEOUT));
    let (raw_head, head) = match read_request_head(&mut client_stream) {
        Ok(parsed) => parsed,
        // The runtime's own readiness probe (gateway_info_json -> mochReady)
        // connects and closes without sending a request. The app polls that
        // field several times a second while booting, so logging each one
        // would bury the real lines.
        Err("eof before request head") => return,
        Err(reason) => {
            eprintln!("[moch-gateway] client request read failed: {reason}");
            return;
        }
    };

    // Not logged: any app on the phone can hit this port, and the path is
    // their text.
    if head.method != "GET" || head.path != WS_PATH {
        send_http_error(&mut client_stream, "404 Not Found", "not found\n");
        return;
    }

    let Some(expected_token) = read_session_token(hermes_home) else {
        eprintln!("[moch-gateway] token file unavailable -> 503");
        send_http_error(
            &mut client_stream,
            "503 Service Unavailable",
            "token unavailable\n",
        );
        return;
    };

    let authed = extract_presented_token(&head)
        .as_deref()
        .is_some_and(|tok| constant_time_eq(tok.as_bytes(), expected_token.as_bytes()));
    if !authed {
        eprintln!("[moch-gateway] unauthorized handshake -> 401");
        send_http_error(&mut client_stream, "401 Unauthorized", "unauthorized\n");
        return;
    }

    // Upstream first. The gateway never completes an upgrade it cannot serve:
    // an unreachable or refusing Hermes becomes a refused handshake for the
    // app, which is the case its dial already handles (one retry in the legacy
    // query form, then reconnect with backoff). A socket that opened and then
    // closed would instead be reported as connected for a moment.
    let (mut upstream_ws, upstream_w_pump) =
        match connect_upstream(upstream_port, &head, &expected_token) {
            Ok(up) => up,
            Err(e) => {
                eprintln!("[moch-gateway] upstream connect/handshake failed on port {upstream_port}: {e}");
                send_http_error(&mut client_stream, "502 Bad Gateway", "upstream unavailable\n");
                return;
            }
        };

    let Ok(client_r) = client_stream.try_clone() else {
        return;
    };
    let Ok(client_w_hs) = client_stream.try_clone() else {
        return;
    };
    let split_client = SplitWsStream::new(raw_head, client_r, client_w_hs);
    let mut client_ws = match accept(split_client) {
        Ok(ws) => ws,
        Err(e) => {
            eprintln!("[moch-gateway] client ws handshake failed: {e}");
            return;
        }
    };

    let _ = client_ws.get_ref().reader_ref().set_nodelay(true);
    let _ = upstream_ws.get_ref().reader_ref().set_nodelay(true);
    // Established connections have no idle timeout.
    let _ = client_ws.get_ref().reader_ref().set_read_timeout(None);
    let _ = client_ws.get_ref().reader_ref().set_write_timeout(None);
    let _ = upstream_ws.get_ref().reader_ref().set_read_timeout(None);
    let _ = upstream_ws.get_ref().reader_ref().set_write_timeout(None);

    client_ws.get_mut().detach_writer();
    upstream_ws.get_mut().detach_writer();

    let Ok(client_ctl) = client_ws.get_ref().reader_ref().try_clone() else {
        return;
    };
    let Ok(upstream_ctl) = upstream_ws.get_ref().reader_ref().try_clone() else {
        return;
    };

    let client_writer = Arc::new(Mutex::new(WebSocket::from_raw_socket(
        WriteOnlyStream(client_stream),
        Role::Server,
        None,
    )));
    let upstream_writer = Arc::new(Mutex::new(WebSocket::from_raw_socket(
        WriteOnlyStream(upstream_w_pump),
        Role::Client,
        None,
    )));
    let closing = Arc::new(AtomicBool::new(false));

    let u2c_client_writer = Arc::clone(&client_writer);
    let u2c_upstream_writer = Arc::clone(&upstream_writer);
    let u2c_client_ctl = match client_ctl.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };
    let u2c_upstream_ctl = match upstream_ctl.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };
    let u2c_closing = Arc::clone(&closing);

    let u2c_handle = std::thread::spawn(move || loop {
        match upstream_ws.read() {
            Ok(Message::Ping(data)) => {
                if let Ok(mut w) = u2c_upstream_writer.lock() {
                    if w.send(Message::Pong(data)).is_err() {
                        initiate_close(
                            &u2c_closing,
                            &u2c_upstream_writer,
                            &u2c_client_writer,
                            &u2c_upstream_ctl,
                            &u2c_client_ctl,
                            None,
                            false,
                        );
                        break;
                    }
                }
            }
            Ok(Message::Pong(_)) => {}
            Ok(msg @ (Message::Text(_) | Message::Binary(_))) => {
                if let Ok(mut w) = u2c_client_writer.lock() {
                    if w.send(msg).is_err() {
                        initiate_close(
                            &u2c_closing,
                            &u2c_upstream_writer,
                            &u2c_client_writer,
                            &u2c_upstream_ctl,
                            &u2c_client_ctl,
                            None,
                            false,
                        );
                        break;
                    }
                }
            }
            Ok(Message::Close(frame)) => {
                initiate_close(
                    &u2c_closing,
                    &u2c_upstream_writer,
                    &u2c_client_writer,
                    &u2c_upstream_ctl,
                    &u2c_client_ctl,
                    frame,
                    true,
                );
                break;
            }
            Ok(Message::Frame(_)) => {}
            Err(_) => {
                initiate_close(
                    &u2c_closing,
                    &u2c_upstream_writer,
                    &u2c_client_writer,
                    &u2c_upstream_ctl,
                    &u2c_client_ctl,
                    None,
                    false,
                );
                break;
            }
        }
    });

    loop {
        match client_ws.read() {
            Ok(Message::Ping(data)) => {
                if let Ok(mut w) = client_writer.lock() {
                    if w.send(Message::Pong(data)).is_err() {
                        initiate_close(
                            &closing,
                            &client_writer,
                            &upstream_writer,
                            &client_ctl,
                            &upstream_ctl,
                            None,
                            false,
                        );
                        break;
                    }
                }
            }
            Ok(Message::Pong(_)) => {}
            Ok(Message::Text(txt)) => match try_handle_local_request(&txt, local_port, upstream_port)
            {
                LocalDispatch::Handled(Some(resp)) => {
                    if let Ok(mut w) = client_writer.lock() {
                        if w.send(Message::Text(resp)).is_err() {
                            initiate_close(
                                &closing,
                                &client_writer,
                                &upstream_writer,
                                &client_ctl,
                                &upstream_ctl,
                                None,
                                false,
                            );
                            break;
                        }
                    }
                }
                LocalDispatch::Handled(None) => {}
                LocalDispatch::Forward => {
                    if let Ok(mut w) = upstream_writer.lock() {
                        if w.send(Message::Text(txt)).is_err() {
                            initiate_close(
                                &closing,
                                &client_writer,
                                &upstream_writer,
                                &client_ctl,
                                &upstream_ctl,
                                None,
                                false,
                            );
                            break;
                        }
                    }
                }
            },
            Ok(Message::Binary(bin)) => {
                if let Ok(mut w) = upstream_writer.lock() {
                    if w.send(Message::Binary(bin)).is_err() {
                        initiate_close(
                            &closing,
                            &client_writer,
                            &upstream_writer,
                            &client_ctl,
                            &upstream_ctl,
                            None,
                            false,
                        );
                        break;
                    }
                }
            }
            Ok(Message::Close(frame)) => {
                initiate_close(
                    &closing,
                    &client_writer,
                    &upstream_writer,
                    &client_ctl,
                    &upstream_ctl,
                    frame,
                    true,
                );
                break;
            }
            Ok(Message::Frame(_)) => {}
            Err(_) => {
                initiate_close(
                    &closing,
                    &client_writer,
                    &upstream_writer,
                    &client_ctl,
                    &upstream_ctl,
                    None,
                    false,
                );
                break;
            }
        }
    }

    let _ = u2c_handle.join();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::borrow::Cow;
    use std::sync::atomic::AtomicU64;
    use std::sync::mpsc;
    use tungstenite::handshake::server::{Request as HsRequest, Response as HsResponse};
    use tungstenite::protocol::frame::coding::CloseCode;
    use tungstenite::{accept_hdr, connect, Error as WsError};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);
    const TEST_TIMEOUT: Duration = Duration::from_secs(5);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "moch-gw-test-{label}-{}-{n}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn write_token(&self, token: &str) {
            fs::write(self.path.join(TOKEN_FILENAME), format!("{token}\n")).unwrap();
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    struct FakeUpstreamRecord {
        uri: String,
        headers: Vec<(String, String)>,
        messages: Vec<Message>,
        close_frame: Option<(u16, String)>,
        /// Pongs the gateway sent back, in order.
        pongs: Vec<Vec<u8>>,
    }

    struct FakeUpstream {
        port: u16,
        records_rx: mpsc::Receiver<FakeUpstreamRecord>,
        event_tx: mpsc::Sender<Message>,
        /// The token this fake currently lets through.
        expected_token: Arc<Mutex<String>>,
    }

    impl FakeUpstream {
        /// `valid_token` is the only credential this fake accepts, and only
        /// when it rides in the query. That is how Hermes' WebSocket gate
        /// behaves: it never reads the session header, which there is for
        /// HTTP routes only.
        fn start(valid_token: &str) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let (records_tx, records_rx) = mpsc::channel();
            let (event_tx, event_rx) = mpsc::channel::<Message>();
            let event_rx = Arc::new(Mutex::new(event_rx));
            let expected_token = Arc::new(Mutex::new(valid_token.to_string()));
            let expected_slot = Arc::clone(&expected_token);

            std::thread::spawn(move || {
                for accepted in listener.incoming() {
                    let Ok(stream) = accepted else {
                        break;
                    };
                    let _ = stream.set_nodelay(true);
                    let records_tx = records_tx.clone();
                    let event_rx = Arc::clone(&event_rx);
                    let expected_token = Arc::clone(&expected_token);

                    std::thread::spawn(move || {
                        let mut captured_uri = String::new();
                        let mut captured_headers = Vec::new();
                        let ws = accept_hdr(stream, |req: &HsRequest, resp: HsResponse| {
                            captured_uri = req.uri().to_string();
                            for (k, v) in req.headers() {
                                if let Ok(vs) = v.to_str() {
                                    captured_headers.push((k.as_str().to_string(), vs.to_string()));
                                }
                            }
                            let presented = req
                                .uri()
                                .query()
                                .and_then(|q| q.split('&').find_map(|pair| pair.strip_prefix("token=")));
                            if presented != Some(expected_token.lock().unwrap().as_str()) {
                                return Err(tungstenite::http::Response::builder()
                                    .status(403)
                                    .body(Some("forbidden".to_string()))
                                    .unwrap());
                            }
                            Ok(resp)
                        });
                        let Ok(mut ws) = ws else {
                            return;
                        };
                        let _ = ws.get_ref().set_read_timeout(Some(Duration::from_millis(50)));
                        let mut messages = Vec::new();
                        let mut close_frame = None;
                        let mut pongs = Vec::new();

                        loop {
                            while let Ok(ev) = event_rx.lock().unwrap().try_recv() {
                                if ws.send(ev).is_err() {
                                    break;
                                }
                            }
                            match ws.read() {
                                Ok(msg @ Message::Text(_)) => {
                                    if let Message::Text(ref txt) = msg {
                                        if let Ok(Value::Object(obj)) =
                                            serde_json::from_str::<Value>(txt)
                                        {
                                            if let Some(id) = obj.get("id") {
                                                let reply = json!({
                                                    "jsonrpc": "2.0",
                                                    "id": id,
                                                    "result": { "echoed": obj.get("method").cloned().unwrap_or(Value::Null) }
                                                })
                                                .to_string();
                                                let _ = ws.send(Message::Text(reply));
                                            }
                                        }
                                    }
                                    messages.push(msg);
                                }
                                Ok(msg @ Message::Binary(_)) => {
                                    messages.push(msg);
                                }
                                Ok(Message::Pong(data)) => pongs.push(data.to_vec()),
                                Ok(Message::Close(frame)) => {
                                    close_frame = frame
                                        .map(|f| (u16::from(f.code), f.reason.to_string()));
                                    break;
                                }
                                Err(WsError::ConnectionClosed) => break,
                                Err(WsError::Io(ref e))
                                    if matches!(
                                        e.kind(),
                                        ErrorKind::WouldBlock | ErrorKind::TimedOut
                                    ) =>
                                {
                                    continue;
                                }
                                Err(_) => break,
                                Ok(_) => {}
                            }
                        }

                        let _ = records_tx.send(FakeUpstreamRecord {
                            uri: captured_uri,
                            headers: captured_headers,
                            messages,
                            close_frame,
                            pongs,
                        });
                    });
                }
            });

            Self {
                port,
                records_rx,
                event_tx,
                expected_token: expected_slot,
            }
        }

        /// Change the token this fake accepts (a rotated token file).
        fn allow(&self, token: &str) {
            *self.expected_token.lock().unwrap() = token.to_string();
        }
    }

    fn unused_ephemeral_port() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    }

    fn connect_with_token_header(
        port: u16,
        path_and_query: &str,
        token: Option<&str>,
        extra_headers: &[(&str, &str)],
    ) -> Result<
        (
            WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>,
            tungstenite::handshake::client::Response,
        ),
        WsError,
    > {
        let uri: tungstenite::http::Uri =
            format!("ws://127.0.0.1:{port}{path_and_query}").parse().unwrap();
        let mut builder = ClientRequestBuilder::new(uri);
        if let Some(tok) = token {
            builder = builder.with_header("X-Hermes-Session-Token", tok);
        }
        for (k, v) in extra_headers {
            builder = builder.with_header(*k, *v);
        }
        connect(builder)
    }

    #[test]
    fn auth_missing_and_wrong_token_rejected_with_401() {
        let tmp = TempDir::new("auth401");
        tmp.write_token("secret-token-123");
        let upstream_port = unused_ephemeral_port();
        let gw = MochGateway::bind_and_start(None, upstream_port, tmp.path.clone()).unwrap();

        match connect_with_token_header(gw.port(), WS_PATH, None, &[]) {
            Err(WsError::Http(resp)) => assert_eq!(resp.status().as_u16(), 401),
            other => panic!("expected 401 for missing token, got {other:?}"),
        }

        match connect_with_token_header(gw.port(), WS_PATH, Some("wrong-token"), &[]) {
            Err(WsError::Http(resp)) => assert_eq!(resp.status().as_u16(), 401),
            other => panic!("expected 401 for wrong token, got {other:?}"),
        }
    }

    #[test]
    fn non_ws_path_returns_404_and_missing_token_file_returns_503() {
        let tmp = TempDir::new("404-503");
        let upstream_port = unused_ephemeral_port();
        let gw = MochGateway::bind_and_start(None, upstream_port, tmp.path.clone()).unwrap();

        // Missing token file -> 503 on /api/ws
        match connect_with_token_header(gw.port(), WS_PATH, Some("anything"), &[]) {
            Err(WsError::Http(resp)) => assert_eq!(resp.status().as_u16(), 503),
            other => panic!("expected 503 when token file missing, got {other:?}"),
        }

        // Wrong path -> 404 (both WebSocket upgrade and plain HTTP GET)
        match connect_with_token_header(gw.port(), "/not-ws", Some("anything"), &[]) {
            Err(WsError::Http(resp)) => assert_eq!(resp.status().as_u16(), 404),
            other => panic!("expected 404 for wrong path, got {other:?}"),
        }

        let mut plain = TcpStream::connect(format!("127.0.0.1:{}", gw.port())).unwrap();
        plain.set_read_timeout(Some(TEST_TIMEOUT)).unwrap();
        plain
            .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .unwrap();
        let mut resp_buf = String::new();
        plain.read_to_string(&mut resp_buf).unwrap();
        assert!(
            resp_buf.starts_with("HTTP/1.1 404 "),
            "expected HTTP 404 for plain GET, got {resp_buf:?}"
        );
    }

    #[test]
    fn auth_header_and_query_param_both_upgrade_and_forward_headers() {
        let tmp = TempDir::new("auth-ok");
        tmp.write_token("tok-abc-999");
        let upstream = FakeUpstream::start("tok-abc-999");
        let gw = MochGateway::bind_and_start(None, upstream.port, tmp.path.clone()).unwrap();

        // 1. Header auth, as the app dials by default: no token in the URL.
        //    The gateway must present it to Hermes in the query itself.
        let (mut ws_hdr, _) = connect_with_token_header(
            gw.port(),
            "/api/ws?client=app",
            Some("tok-abc-999"),
            &[("X-Hermes-Push-Token", "push-xyz"), ("X-Other-Header", "drop-me")],
        )
        .unwrap();
        ws_hdr.close(None).unwrap();
        let rec1 = upstream.records_rx.recv_timeout(TEST_TIMEOUT).unwrap();
        assert_eq!(rec1.uri, "/api/ws?client=app&token=tok-abc-999");
        assert!(rec1
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-hermes-session-token") && v == "tok-abc-999"));
        assert!(rec1
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-hermes-push-token") && v == "push-xyz"));
        assert!(!rec1
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("x-other-header")));

        // 2. Legacy query auth: the rest of the client's query is kept and the
        //    token is carried through.
        let (mut ws_qry, _) = connect_with_token_header(
            gw.port(),
            "/api/ws?token=tok-abc-999&v=1",
            None,
            &[],
        )
        .unwrap();
        ws_qry.close(None).unwrap();
        let rec2 = upstream.records_rx.recv_timeout(TEST_TIMEOUT).unwrap();
        assert_eq!(rec2.uri, "/api/ws?v=1&token=tok-abc-999");
        assert!(rec2
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-hermes-session-token") && v == "tok-abc-999"));

        // 3. A wrong token in the query beside a valid one in the header: the
        //    client is authenticated by the header, and Hermes must still see
        //    the real token, never the client's stray one.
        let (mut ws_mixed, _) = connect_with_token_header(
            gw.port(),
            "/api/ws?token=not-the-token&x=1",
            Some("tok-abc-999"),
            &[],
        )
        .unwrap();
        ws_mixed.close(None).unwrap();
        let rec3 = upstream.records_rx.recv_timeout(TEST_TIMEOUT).unwrap();
        assert_eq!(rec3.uri, "/api/ws?x=1&token=tok-abc-999");
    }

    #[test]
    fn proxies_requests_responses_and_events_unchanged() {
        let tmp = TempDir::new("proxy");
        tmp.write_token("tok-proxy");
        let upstream = FakeUpstream::start("tok-proxy");
        let gw = MochGateway::bind_and_start(None, upstream.port, tmp.path.clone()).unwrap();

        let (mut client, _) =
            connect_with_token_header(gw.port(), WS_PATH, Some("tok-proxy"), &[]).unwrap();
        if let tungstenite::stream::MaybeTlsStream::Plain(ref s) = client.get_ref() {
            s.set_read_timeout(Some(TEST_TIMEOUT)).unwrap();
        }

        // Non-canonical whitespace / field order must reach upstream byte-identical.
        let raw_req = r#"{  "jsonrpc": "2.0",  "id": "r1", "method": "session.list", "params": { "a": 1 } }"#;
        client.send(Message::Text(raw_req.to_string())).unwrap();

        let resp_msg = client.read().unwrap();
        let Message::Text(resp_txt) = resp_msg else {
            panic!("expected text response, got {resp_msg:?}");
        };
        let resp_val: Value = serde_json::from_str(&resp_txt).unwrap();
        assert_eq!(resp_val["id"], "r1");
        assert_eq!(resp_val["result"]["echoed"], "session.list");

        // Also verify binary, non-JSON text, and batch array pass through untouched.
        let raw_batch = r#"[{"jsonrpc":"2.0","id":"b1","method":"moch.gateway.ping"}]"#;
        client.send(Message::Text(raw_batch.to_string())).unwrap();
        client.send(Message::Text("not-json-at-all".to_string())).unwrap();
        client.send(Message::Binary(vec![1, 2, 3, 4])).unwrap();

        // Upstream emits an event to client unchanged.
        let raw_event = r#"{"jsonrpc":"2.0","method":"event","params":{"type":"chat.delta","text":"hi"}}"#;
        upstream
            .event_tx
            .send(Message::Text(raw_event.to_string()))
            .unwrap();
        let ev_msg = client.read().unwrap();
        assert_eq!(ev_msg, Message::Text(raw_event.to_string()));

        // Ping is answered promptly with Pong carrying the same payload.
        client.send(Message::Ping(b"hb".to_vec())).unwrap();
        assert_eq!(client.read().unwrap(), Message::Pong(b"hb".to_vec()));

        // Close code and reason propagate to upstream.
        client
            .close(Some(CloseFrame {
                code: CloseCode::Normal,
                reason: Cow::Borrowed("bye"),
            }))
            .unwrap();
        let rec = upstream.records_rx.recv_timeout(TEST_TIMEOUT).unwrap();
        assert_eq!(rec.messages[0], Message::Text(raw_req.to_string()));
        assert_eq!(rec.messages[1], Message::Text(raw_batch.to_string()));
        assert_eq!(rec.messages[2], Message::Text("not-json-at-all".to_string()));
        assert_eq!(rec.messages[3], Message::Binary(vec![1, 2, 3, 4]));
        assert_eq!(rec.close_frame, Some((1000, "bye".to_string())));
    }

    #[test]
    fn reads_token_file_per_connection_without_caching() {
        let tmp = TempDir::new("token-rotate");
        tmp.write_token("token-v1");
        let upstream = FakeUpstream::start("token-v1");
        let gw = MochGateway::bind_and_start(None, upstream.port, tmp.path.clone()).unwrap();

        let (mut c1, _) =
            connect_with_token_header(gw.port(), WS_PATH, Some("token-v1"), &[]).unwrap();
        c1.close(None).unwrap();
        let _ = upstream.records_rx.recv_timeout(TEST_TIMEOUT).unwrap();

        tmp.write_token("token-v2");
        upstream.allow("token-v2");
        match connect_with_token_header(gw.port(), WS_PATH, Some("token-v1"), &[]) {
            Err(WsError::Http(resp)) => assert_eq!(resp.status().as_u16(), 401),
            other => panic!("expected 401 for stale token, got {other:?}"),
        }

        let (mut c2, _) =
            connect_with_token_header(gw.port(), WS_PATH, Some("token-v2"), &[]).unwrap();
        c2.close(None).unwrap();
        let _ = upstream.records_rx.recv_timeout(TEST_TIMEOUT).unwrap();
    }

    #[test]
    fn local_methods_answered_and_never_forwarded() {
        let tmp = TempDir::new("local-rpc");
        tmp.write_token("tok-local");
        let upstream = FakeUpstream::start("tok-local");
        let gw = MochGateway::bind_and_start(None, upstream.port, tmp.path.clone()).unwrap();

        let (mut client, _) =
            connect_with_token_header(gw.port(), WS_PATH, Some("tok-local"), &[]).unwrap();
        if let tungstenite::stream::MaybeTlsStream::Plain(ref s) = client.get_ref() {
            s.set_read_timeout(Some(TEST_TIMEOUT)).unwrap();
        }

        // 1. moch.gateway.ping
        client
            .send(Message::Text(
                json!({"jsonrpc": "2.0", "id": 1, "method": "moch.gateway.ping", "params": {}})
                    .to_string(),
            ))
            .unwrap();
        let ping_val: Value = serde_json::from_str(&client.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(ping_val, json!({"jsonrpc": "2.0", "id": 1, "result": {"ok": true}}));

        // 2. moch.gateway.status
        client
            .send(Message::Text(
                json!({"jsonrpc": "2.0", "id": "s2", "method": "moch.gateway.status"}).to_string(),
            ))
            .unwrap();
        let status_val: Value =
            serde_json::from_str(&client.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(
            status_val,
            json!({
                "jsonrpc": "2.0",
                "id": "s2",
                "result": {
                    "ok": true,
                    "port": gw.port(),
                    "hermesPort": upstream.port,
                    "hermesReady": true,
                }
            })
        );

        // 3. Unknown moch.gateway.* -> -32601
        client
            .send(Message::Text(
                json!({"jsonrpc": "2.0", "id": 3, "method": "moch.gateway.nope"}).to_string(),
            ))
            .unwrap();
        let nope_val: Value = serde_json::from_str(&client.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(nope_val["id"], 3);
        assert_eq!(nope_val["error"]["code"], -32601);

        // 4. Notification in local namespace (no id) is dropped without reply or forwarding
        client
            .send(Message::Text(
                json!({"jsonrpc": "2.0", "method": "moch.gateway.ping"}).to_string(),
            ))
            .unwrap();

        // Send a proxied message after to prove the notification produced no local reply.
        client
            .send(Message::Text(
                json!({"jsonrpc": "2.0", "id": 4, "method": "gateway.ping"}).to_string(),
            ))
            .unwrap();
        let proxied_val: Value =
            serde_json::from_str(&client.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(proxied_val["id"], 4);

        client.close(None).unwrap();
        let rec = upstream.records_rx.recv_timeout(TEST_TIMEOUT).unwrap();
        assert_eq!(rec.messages.len(), 1);
    }

    #[test]
    fn connections_are_capped_before_a_thread_is_spawned() {
        let tmp = TempDir::new("cap");
        tmp.write_token("tok");
        let gw = MochGateway::bind_and_start(None, unused_ephemeral_port(), tmp.path.clone()).unwrap();

        // Each of these holds a slot while it withholds its request head.
        let mut held = Vec::new();
        for _ in 0..MAX_CONNECTIONS {
            held.push(TcpStream::connect(("127.0.0.1", gw.port())).unwrap());
        }

        let mut extra = TcpStream::connect(("127.0.0.1", gw.port())).unwrap();
        extra.set_read_timeout(Some(TEST_TIMEOUT)).unwrap();
        let mut reply = String::new();
        extra.read_to_string(&mut reply).unwrap();
        assert!(
            reply.starts_with("HTTP/1.1 503 "),
            "expected the upgrade to be refused with 503, got {reply:?}"
        );
    }

    #[test]
    fn a_taken_preferred_port_falls_back_to_an_os_assigned_port() {
        let tmp = TempDir::new("port-taken");
        tmp.write_token("tok");
        let taken = TcpListener::bind("127.0.0.1:0").unwrap();
        let taken_port = taken.local_addr().unwrap().port();
        let gw =
            MochGateway::bind_and_start(Some(taken_port), unused_ephemeral_port(), tmp.path.clone()).unwrap();
        assert_ne!(gw.port(), taken_port);

        // It serves on the port it reports: with nothing upstream the upgrade
        // is answered, and refused, there.
        match connect_with_token_header(gw.port(), WS_PATH, Some("tok"), &[]) {
            Err(WsError::Http(resp)) => assert_eq!(resp.status().as_u16(), 502),
            other => panic!("expected the upgrade to be refused with 502, got {other:?}"),
        }
    }

    #[test]
    fn upstream_query_always_carries_the_gateways_token() {
        assert_eq!(upstream_query(None, "tok"), "token=tok");
        assert_eq!(upstream_query(Some(""), "tok"), "token=tok");
        assert_eq!(upstream_query(Some("client=app"), "tok"), "client=app&token=tok");
        assert_eq!(upstream_query(Some("token=old&v=1"), "tok"), "v=1&token=tok");
        assert_eq!(upstream_query(Some("a=1&to%6ben=old"), "tok"), "a=1&token=tok");
        assert_eq!(upstream_query(Some("a=1&&b=2"), "tok"), "a=1&b=2&token=tok");
    }

    #[test]
    fn upstream_down_or_refusing_refuses_the_upgrade_with_502() {
        // Nothing listening upstream.
        let tmp = TempDir::new("upstream-down");
        tmp.write_token("tok-down");
        let dead_port = unused_ephemeral_port();
        let gw = MochGateway::bind_and_start(None, dead_port, tmp.path.clone()).unwrap();
        match connect_with_token_header(gw.port(), WS_PATH, Some("tok-down"), &[]) {
            Err(WsError::Http(resp)) => assert_eq!(resp.status().as_u16(), 502),
            other => panic!("expected the upgrade to be refused with 502, got {other:?}"),
        }

        // An upstream that refuses the handshake: the fake wants another token.
        let tmp = TempDir::new("upstream-refusing");
        tmp.write_token("tok-real");
        let upstream = FakeUpstream::start("not-the-token");
        let gw = MochGateway::bind_and_start(None, upstream.port, tmp.path.clone()).unwrap();
        match connect_with_token_header(gw.port(), WS_PATH, Some("tok-real"), &[]) {
            Err(WsError::Http(resp)) => assert_eq!(resp.status().as_u16(), 502),
            other => panic!("expected the upgrade to be refused with 502, got {other:?}"),
        }
    }

    #[test]
    fn upstream_ping_answered_and_upstream_close_forwarded() {
        let tmp = TempDir::new("upstream-close");
        tmp.write_token("tok-up");
        let upstream = FakeUpstream::start("tok-up");
        let gw = MochGateway::bind_and_start(None, upstream.port, tmp.path.clone()).unwrap();

        let (mut client, _) =
            connect_with_token_header(gw.port(), WS_PATH, Some("tok-up"), &[]).unwrap();
        if let tungstenite::stream::MaybeTlsStream::Plain(ref s) = client.get_ref() {
            s.set_read_timeout(Some(TEST_TIMEOUT)).unwrap();
        }

        // The fake plays Hermes: a keepalive ping, then a close with a code and
        // a reason. Hermes closing is what makes the app reconnect, so its
        // close must reach the client unchanged.
        upstream
            .event_tx
            .send(Message::Ping(b"keepalive".to_vec()))
            .unwrap();
        upstream
            .event_tx
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::Restart,
                reason: Cow::Borrowed("hermes restarting"),
            })))
            .unwrap();

        match client.read() {
            Ok(Message::Close(Some(frame))) => {
                assert_eq!(u16::from(frame.code), u16::from(CloseCode::Restart));
                assert_eq!(frame.reason, "hermes restarting");
            }
            other => panic!("expected the upstream's close frame, got {other:?}"),
        }
        let _ = client.close(None);

        let rec = upstream.records_rx.recv_timeout(TEST_TIMEOUT).unwrap();
        assert_eq!(rec.pongs, vec![b"keepalive".to_vec()]);
        assert_eq!(
            rec.close_frame,
            Some((u16::from(CloseCode::Restart), "hermes restarting".to_string()))
        );
    }

}
