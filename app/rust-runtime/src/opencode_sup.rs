use crate::browser_mcp;
use crate::linux_env::exec_in_guest;
use crate::state::get_config;
use crate::terminal;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const OC_PORT: u16 = 4096;
const OC_USER: &str = "opencode";
const LAUNCH_COOLDOWN_S: u64 = 15;

static LAUNCH_LOCK: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

fn launch_lock() -> &'static Mutex<Option<Instant>> {
    LAUNCH_LOCK.get_or_init(|| Mutex::new(None))
}

/// Last time the in-guest `command -v opencode` probe found the binary.
/// The TS side probes too (cached there); a guest exec is seconds on a
/// phone, so a fresh positive here skips re-probing on every ensure.
static FOUND_LOCK: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

fn found_lock() -> &'static Mutex<Option<Instant>> {
    FOUND_LOCK.get_or_init(|| Mutex::new(None))
}

/// Guest-rootfs paths where the OpenCode binary can live, checked directly
/// from the host. Mirrors OC_BINARY_PROBE / OC_HOST_BINARY_PATHS in
/// ocLaunch.ts / thinker.ts. A guest exec probe spawns proot and (in TS) runs
/// `opencode --version` (Bun), seconds on a phone — unacceptable on the app
/// restart hot path before the server is even launched.
const HOST_BINARY_PATHS: [&str; 6] = [
    "usr/local/bin/opencode",
    "root/.opencode/bin/opencode",
    "root/.local/bin/opencode",
    "opt/opencode/bin/opencode",
    "usr/bin/opencode",
    "bin/opencode",
];

fn binary_in_host_rootfs(cfg: &crate::state::RuntimeConfig) -> bool {
    let rootfs = cfg.linux_dir.join("rootfs");
    HOST_BINARY_PATHS.iter().any(|rel| {
        let path = rootfs.join(rel);
        std::fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
    })
}

fn sh_quote(val: &str) -> String {
    format!("'{}'", val.replace('\'', "'\\''"))
}

pub fn guest_alive(password: &str) -> bool {
    let addr: std::net::SocketAddr = match format!("127.0.0.1:{OC_PORT}").parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    // Short timeouts: this runs in the startup poll loop (and once up-front).
    // A refused loopback connect fails instantly anyway; the caps only bound
    // the accept-but-not-responding case (Bun mid-boot), where a 5 s read
    // timeout + 1.5 s sleep made each poll cycle ~6.5 s.
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_secs(1)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let creds = B64.encode(format!("{OC_USER}:{password}"));
    let req = format!(
        "GET /api/info HTTP/1.1\r\nHost: 127.0.0.1:{OC_PORT}\r\nAuthorization: Basic {creds}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 512];
    let n = stream.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    head.lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .map(|c| (200..300).contains(&c))
        .unwrap_or(false)
}

fn start_browser_stack() -> Value {
    // Start the phone-control MCP first: it writes its host record into the
    // shared registry, which the OpenCode seed below projects alongside the
    // browser server. OpenCode needs no phone-specific code.
    let mobile = crate::mobile_mcp::ensure_started();
    if mobile.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        eprintln!("[moch-runtime] mobile MCP did not start: {mobile}");
    }
    let started = browser_mcp::ensure_started();
    let url = started.get("url").and_then(|v| v.as_str()).map(str::to_string);
    let browser_ok = started.get("ok").and_then(|v| v.as_bool()) == Some(true);
    // Project both the browser server (when up) and every custom MCP from the
    // shared registry into opencode.json. This runs on every ensure, so a
    // freshly installed/rebuilt guest gets the user's servers too.
    let seed = browser_mcp::seed_opencode_config_with(if browser_ok { url.as_deref() } else { None });
    let mut obj = started.as_object().cloned().unwrap_or_default();
    obj.remove("url");
    obj.insert("seed".to_string(), seed.clone());
    if browser_ok {
        if let Some(url) = url {
            // The URL carries the server token: this object travels back to the
            // app layer as status, so it stops here. `port` replaces it for the
            // status readers that predate the URL (TS + Kotlin type it).
            if let Some(port) = url.rsplit_once(':').and_then(|(_, rest)| rest.split('/').next()) {
                obj.insert("port".to_string(), json!(port.parse::<u16>().unwrap_or(0)));
            }
        }
        if seed.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            // Surface a config-write failure through the browser_mcp status
            // the app already logs instead of hiding it in the nested seed.
            obj.insert("ok".to_string(), json!(false));
            obj.insert(
                "error".to_string(),
                seed.get("error").cloned().unwrap_or_else(|| json!("opencode.json seeding failed")),
            );
        }
    }

    // The theme MCP server is host-managed like moch-browser. Start it here and
    // merge its entry into the same opencode.json after the browser/registry
    // seed so all three coexist (each merge preserves existing servers).
    let theme_started = crate::theme_mcp::ensure_started();
    let theme_url = theme_started.get("url").and_then(|v| v.as_str()).map(str::to_string);
    let theme_ok = theme_started.get("ok").and_then(|v| v.as_bool()) == Some(true);
    let mut theme_obj = crate::theme_mcp::redact_status(theme_started);
    if let Some(theme_obj) = theme_obj.as_object_mut() {
        if theme_ok {
            if let Some(theme_url) = theme_url {
                theme_obj.insert("seed".to_string(), crate::theme_mcp::seed_opencode_config(&theme_url));
            }
        } else {
            theme_obj.remove("seed");
        }
    }

    json!({ "browser_mcp": Value::Object(obj), "theme_mcp": theme_obj })
}

fn write_legacy_pty(text: &str) -> bool {
    let b64 = B64.encode(text.as_bytes());
    terminal::write_session_internal(terminal::LEGACY_SESSION_ID, &b64, true)
        .get("ok")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn type_hidden_launch(password: &str) -> bool {
    if !write_legacy_pty(" export HISTCONTROL=ignorespace; stty -echo\n") {
        return false;
    }
    std::thread::sleep(Duration::from_millis(200));
    let cmd = format!(
        " exec 2>/dev/null; cd /workspace && export OPENCODE_PASSWORD={} && opencode serve --hostname 127.0.0.1 --port {OC_PORT} >/root/opencode.log 2>&1 & exec 2>&1\n",
        sh_quote(password)
    );
    let wrote = write_legacy_pty(&cmd);
    std::thread::sleep(Duration::from_millis(200));
    let _ = write_legacy_pty(" stty echo\n");
    wrote
}

pub fn ensure_server(password: &str, launch: bool) -> Value {
    if password.trim().is_empty() {
        return json!({ "ok": false, "error": "password required" });
    }
    if guest_alive(password) {
        let mut out = json!({ "ok": true, "started": false });
        if let Some(b) = start_browser_stack().as_object() {
            if let Some(m) = out.as_object_mut() {
                for (k, v) in b {
                    m.insert(k.clone(), v.clone());
                }
            }
        }
        return out;
    }

    // PATH-only probing misses installer locations the user's interactive
    // shell sources via .bashrc (~/.opencode/bin) — check the known drop
    // locations on the host rootfs first (microseconds, no proot), then fall
    // back to the guest-shell probe mirroring OC_BINARY_PROBE in ocLaunch.ts.
    let found = if get_config().map(|c| binary_in_host_rootfs(&c)).unwrap_or(false) {
        true
    } else {
        match found_lock().lock().ok().and_then(|g| *g) {
            Some(at) if at.elapsed() < Duration::from_secs(120) => true,
            _ => {
                let which = exec_in_guest(
                    "command -v opencode || ls -x /usr/local/bin/opencode /root/.opencode/bin/opencode /root/.local/bin/opencode /opt/opencode/bin/opencode /usr/bin/opencode 2>/dev/null | head -1",
                    15,
                );
                let f = which
                    .get("stdout")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                if f {
                    if let Ok(mut g) = found_lock().lock() {
                        *g = Some(Instant::now());
                    }
                }
                f
            }
        }
    };
    if !found {
        return json!({
            "ok": false,
            "error": "OpenCode is not installed in the Linux guest — switch to OpenCode in Settings to install it."
        });
    }

    let mut browser = if launch {
        let b = start_browser_stack();
        let mut last_guard = launch_lock().lock().unwrap();
        if !terminal::is_legacy_running() {
            let boot = terminal::start_session_internal(
                terminal::LEGACY_SESSION_ID,
                None,
                80,
                24,
                true,
            );
            if boot.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                let err = boot
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("the terminal session could not start")
                    .trim()
                    .to_string();
                return json!({ "ok": false, "error": err });
            }
        }
        let in_cooldown = last_guard
            .map(|t| t.elapsed() < Duration::from_secs(LAUNCH_COOLDOWN_S))
            .unwrap_or(false);
        if !in_cooldown {
            *last_guard = Some(Instant::now());
            if !type_hidden_launch(password) {
                return json!({ "ok": false, "error": "could not type the launch command into the terminal" });
            }
        }
        Some(b)
    } else {
        None
    };

    let deadline = Instant::now() + Duration::from_secs(45);
    // Adaptive poll: Bun usually answers within a few seconds of the launch
    // being typed; a fixed 1.5 s sleep added up to that much dead time after
    // readiness on every start. Start tight, back off to 1.5 s.
    let mut delay = Duration::from_millis(200);
    while Instant::now() < deadline {
        if guest_alive(password) {
            let b = browser.take().unwrap_or_else(start_browser_stack);
            let mut out = json!({ "ok": true, "started": true });
            if let (Some(mo), Some(bo)) = (out.as_object_mut(), b.as_object()) {
                for (k, v) in bo {
                    mo.insert(k.clone(), v.clone());
                }
            }
            return out;
        }
        std::thread::sleep(delay);
        delay = std::cmp::min(delay * 2, Duration::from_millis(1500));
    }

    let tail = exec_in_guest("tail -20 /root/opencode.log 2>/dev/null || true", 15);
    let log_str = tail
        .get("stdout")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let log_tail: String = log_str
        .chars()
        .rev()
        .take(1500)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    json!({
        "ok": false,
        "error": format!("OpenCode did not answer on 127.0.0.1:{OC_PORT}"),
        "log": log_tail
    })
}

pub fn stop_server() -> Value {
    let out = exec_in_guest("pkill -f '[o]pencode serve' >/dev/null 2>&1 || true", 20);
    let detail = out
        .get("stdout")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    json!({ "ok": true, "detail": detail })
}
