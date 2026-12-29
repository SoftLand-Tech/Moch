//! On-device llama.cpp runner for Mobile Control.
//!
//! The 292 MB FunctionGemma weights are user-imported, never bundled. The
//! administrator binary (`llama-server`) cannot be exec'd from app data on
//! Android 10+, so it runs inside the existing Alpine guest (the same proot
//! rootfs Hermes uses). This module owns the model/binary checks, the guest
//! install attempt, a supervised spawn on `127.0.0.1:9337`, health probing and
//! clean teardown. The RN controller talks to the server's OpenAI-compatible
//! `/v1` endpoint and never handles the process directly.
//!
//! Exposed to RN through `MochNative` JNI exports in `lib.rs`.

use crate::linux_env::{build_guest_launch, exec_in_guest};
use crate::state::{get_config, RuntimeConfig};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const MODEL_FILE: &str = "moch-fg270m-q8_0.gguf";
pub const RUNNER_PORT: u16 = 9337;
const LOG_FILE: &str = "llama-server.log";
const INSTALL_HINT: &str =
    "llama-server was not found in the Linux guest. Alpine 3.22 has no llama.cpp package, so build it once in Moch Terminal: \
apk add --no-cache build-base cmake git libstdc++ libgomp && git clone --depth 1 https://github.com/ggml-org/llama.cpp /workspace/llama.cpp && \
cmake -S /workspace/llama.cpp -B /workspace/llama.cpp/build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_VULKAN=OFF -DLLAMA_CURL=OFF && \
cmake --build /workspace/llama.cpp/build -j2 --target llama-server && install -m755 /workspace/llama.cpp/build/bin/llama-server /usr/local/bin/llama-server";

static RUN_PID: AtomicI32 = AtomicI32::new(0);
static SERVER_PATH: OnceLock<Mutex<Option<String>>> = OnceLock::new();
/// Why the last supervisor thread saw its llama-server exit (for the UI).
static LAST_EXIT: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn last_exit_lock() -> &'static Mutex<Option<String>> {
    LAST_EXIT.get_or_init(|| Mutex::new(None))
}

fn server_path_cache() -> &'static Mutex<Option<String>> {
    SERVER_PATH.get_or_init(|| Mutex::new(None))
}

fn model_path(cfg: &RuntimeConfig) -> PathBuf {
    cfg.hermes_home.join("mobile").join("models").join(MODEL_FILE)
}

fn runner_state_path(cfg: &RuntimeConfig) -> PathBuf {
    cfg.hermes_home.join("mobile").join("runner.json")
}

fn log_path(cfg: &RuntimeConfig) -> PathBuf {
    cfg.hermes_home.join("logs").join(LOG_FILE)
}

pub fn guest_installed(cfg: &RuntimeConfig) -> bool {
    cfg.linux_dir.join("bin").join("proot").is_file()
        && cfg.linux_dir.join("rootfs").join("etc").join("os-release").is_file()
}

fn looks_gguf(path: &Path) -> bool {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return false,
    };
    if !meta.is_file() || meta.len() < 8 {
        return false;
    }
    let mut head = [0u8; 4];
    match fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)) {
        Ok(_) => &head == b"GGUF",
        Err(_) => false,
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn rootfs_server_paths() -> [&'static str; 6] {
    [
        "usr/bin/llama-server",
        "usr/local/bin/llama-server",
        "bin/llama-server",
        "root/.local/bin/llama-server",
        "opt/llama.cpp/build/bin/llama-server",
        "opt/llama-server/bin/llama-server",
    ]
}

fn known_server_path(cfg: &RuntimeConfig) -> Option<String> {
    let rootfs = cfg.linux_dir.join("rootfs");
    for rel in rootfs_server_paths() {
        if rootfs.join(rel).is_file() {
            return Some(format!("/{rel}"));
        }
    }
    // Common source-build location inside the bind-mounted workspace.
    for rel in ["llama.cpp/build/bin/llama-server", "llama.cpp/build/bin/llama-cli"] {
        if cfg.workspace_dir.join(rel).is_file() {
            return Some(format!("/workspace/{rel}"));
        }
    }
    if let Ok(cache) = server_path_cache().lock() {
        if let Some(path) = cache.as_ref() {
            return Some(path.clone());
        }
    }
    None
}

/// Guest `command -v` probe for a binary outside the known rootfs locations.
fn probe_server_path(cfg: &RuntimeConfig) -> Option<String> {
    if !guest_installed(cfg) {
        return None;
    }
    let out = exec_in_guest("command -v llama-server 2>/dev/null || true", 20);
    let stdout = out.get("stdout").and_then(|v| v.as_str()).unwrap_or("").trim();
    if stdout.is_empty() {
        return None;
    }
    let path = stdout.lines().next().unwrap_or("").trim().to_string();
    if path.is_empty() {
        return None;
    }
    if let Ok(mut cache) = server_path_cache().lock() {
        *cache = Some(path.clone());
    }
    Some(path)
}

fn server_present(cfg: &RuntimeConfig, probe: bool) -> Option<String> {
    known_server_path(cfg).or_else(|| if probe { probe_server_path(cfg) } else { None })
}

fn log_tail_hint(cfg: &RuntimeConfig) -> String {
    format!("See the log tail below or {}", log_path(cfg).display())
}

fn log_tail(cfg: &RuntimeConfig, max: usize) -> String {
    let path = log_path(cfg);
    let raw = match fs::read(&path) {
        Ok(r) => r,
        Err(_) => return String::new(),
    };
    let start = raw.len().saturating_sub(max.max(1));
    String::from_utf8_lossy(&raw[start..]).to_string()
}

fn runner_state_pid(cfg: &RuntimeConfig) -> i32 {
    fs::read_to_string(runner_state_path(cfg))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("pid").and_then(|p| p.as_i64()))
        .unwrap_or(0) as i32
}

fn write_runner_state(cfg: &RuntimeConfig, pid: i32) -> Result<(), String> {
    let path = runner_state_path(cfg);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }
    let body = json!({"pid": pid, "port": RUNNER_PORT, "model": MODEL_FILE}).to_string();
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).map_err(|e| format!("rename {}: {e}", path.display()))
}

fn pid_alive(pid: i32) -> bool {
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

fn kill_pid(pid: i32) {
    if pid <= 0 {
        return;
    }
    unsafe {
        // Negative pid targets the process group set in spawn (proot + guest
        // children); the direct kill is the fallback when no group exists.
        libc::kill(-pid, libc::SIGKILL);
        libc::kill(pid, libc::SIGKILL);
    }
}

/// llama-server answers /health with 200 when ready and 503 while it is still
/// loading the model. Both mean the process is alive; only 200 means usable.
fn health_code() -> u16 {
    let addr = match format!("127.0.0.1:{RUNNER_PORT}").parse() {
        Ok(a) => a,
        Err(_) => return 0,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(400)) {
        Ok(s) => s,
        Err(_) => return 0,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if stream.write_all(req.as_bytes()).is_err() {
        return 0;
    }
    let mut buf = [0u8; 256];
    let n = stream.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    head.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0)
}

fn health_ok() -> bool {
    health_code() == 200
}

/// The status JSON the RN settings screen and the controller both read.
pub fn status_value(cfg: &RuntimeConfig) -> Value {
    let model = model_path(cfg);
    let model_present = model.is_file();
    let model_bytes = fs::metadata(&model).map(|m| m.len()).unwrap_or(0);
    let server = server_present(cfg, false);
    let mut pid = RUN_PID.load(Ordering::SeqCst);
    if pid <= 0 {
        let stored = runner_state_pid(cfg);
        if pid_alive(stored) {
            pid = stored;
        }
    }
    let code = health_code();
    json!({
        "ok": true,
        "running": code == 200,
        "starting": code == 503,
        "port": RUNNER_PORT,
        "baseUrl": format!("http://127.0.0.1:{RUNNER_PORT}/v1"),
        "pid": pid,
        "modelPath": model,
        "modelPresent": model_present,
        "modelBytes": model_bytes,
        "modelGguf": model_present && looks_gguf(&model),
        "serverPresent": server.is_some(),
        "serverPath": server,
        "guestInstalled": guest_installed(cfg),
        "logPath": log_path(cfg),
        "logTail": log_tail(cfg, 1600),
        "lastExit": last_exit_lock().lock().ok().and_then(|g| g.clone()),
        "installHint": INSTALL_HINT,
    })
}

pub fn status() -> Value {
    match get_config() {
        Ok(cfg) => status_value(&cfg),
        Err(e) => json!({"ok": false, "error": e}),
    }
}

pub fn status_json() -> String {
    status().to_string()
}

const INSTALL_COMMAND: &str = r#"if command -v llama-server >/dev/null 2>&1; then echo already; exit 0; fi
if command -v apk >/dev/null 2>&1; then
  for p in llama.cpp llama-cpp llama-cpp-server llama-server; do
    if apk add --no-cache "$p" >/dev/null 2>&1 && command -v llama-server >/dev/null 2>&1; then
      echo "installed:$p"; exit 0
    fi
  done
fi
echo missing
exit 1"#;

fn spawn_server(cfg: &RuntimeConfig, model: &Path, server: &str) -> Result<i32, String> {
    let command = format!(
        "exec {} -m {} --host 127.0.0.1 --port {} --ctx-size 4096 --jinja -ngl 0 -t 4 --alias moch-fg270m-v31",
        shell_quote(server),
        shell_quote(&model.to_string_lossy()),
        RUNNER_PORT
    );
    let log = log_path(cfg);
    if let Some(dir) = log.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }
    let cfg_thread = cfg.clone();
    let (tx, rx) = std::sync::mpsc::channel::<Result<i32, String>>();
    // The supervisor thread owns the child for its whole lifetime. Android
    // delivers PR_SET_PDEATHSIG when the *forking thread* exits, so spawning
    // from the short-lived JNI call thread killed llama-server the moment
    // startLocalModel resolved. This thread lives until the child exits, giving
    // the intended "die with the app process" behaviour instead.
    std::thread::Builder::new()
        .name("moch-llama-supervisor".to_string())
        .spawn(move || {
            let (argv, env) = match build_guest_launch(&cfg_thread, &["/bin/sh", "-c", &command], None, None) {
                Ok(v) => v,
                Err(e) => {
                    let _ = tx.send(Err(e));
                    return;
                }
            };
            let out = match fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&log)
            {
                Ok(o) => o,
                Err(e) => {
                    let _ = tx.send(Err(format!("open {}: {e}", log.display())));
                    return;
                }
            };
            let err = match out.try_clone() {
                Ok(e) => e,
                Err(e) => {
                    let _ = tx.send(Err(format!("clone log handle: {e}")));
                    return;
                }
            };
            let mut cmd = Command::new(&argv[0]);
            cmd.args(&argv[1..])
                .env_clear()
                .envs(&env)
                .stdin(Stdio::null())
                .stdout(Stdio::from(out))
                .stderr(Stdio::from(err));
            cmd.process_group(0);
            unsafe {
                cmd.pre_exec(|| {
                    libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                    Ok(())
                });
            }
            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    let _ = tx.send(Err(format!("spawn llama-server: {e}")));
                    return;
                }
            };
            let pid = child.id() as i32;
            RUN_PID.store(pid, Ordering::SeqCst);
            let _ = tx.send(Ok(pid));
            // Block here for the child's whole life; this thread is the parent
            // whose death should kill the guest server.
            let status = child.wait();
            kill_pid(pid);
            let detail = match status {
                Ok(st) => format!("llama-server exited ({st})"),
                Err(e) => format!("llama-server wait failed ({e})"),
            };
            if let Ok(mut g) = last_exit_lock().lock() {
                *g = Some(detail);
            }
            if RUN_PID.compare_exchange(pid, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
                let _ = write_runner_state(&cfg_thread, 0);
            }
        })
        .map_err(|e| format!("spawn supervisor thread: {e}"))?;
    let pid = rx
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "timed out spawning llama-server".to_string())??;
    // Persist after we know the pid; the supervisor may already have exited
    // (fast crash) — only record a live pid then.
    if pid_alive(pid) {
        write_runner_state(cfg, pid)?;
    } else {
        write_runner_state(cfg, 0)?;
    }
    Ok(pid)
}

fn stop_process(cfg: &RuntimeConfig) -> Value {
    let stored = runner_state_pid(cfg);
    let running_pid = RUN_PID.swap(0, Ordering::SeqCst);
    for pid in [running_pid, stored] {
        if pid > 0 && pid_alive(pid) {
            kill_pid(pid);
        }
    }
    let _ = write_runner_state(cfg, 0);
    if let Ok(mut g) = last_exit_lock().lock() {
        *g = None;
    }
    json!({"ok": true, "stopped": true})
}

pub fn stop_value() -> Value {
    match get_config() {
        Ok(cfg) => {
            let _ = stop_process(&cfg);
            status_value(&cfg)
        }
        Err(e) => json!({"ok": false, "error": e}),
    }
}

pub fn stop_json() -> String {
    stop_value().to_string()
}

pub fn start_value(auto_install: bool) -> Value {
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    start_inner(&cfg, auto_install)
}

pub fn start_json(auto_install: bool) -> String {
    start_value(auto_install).to_string()
}

fn start_inner(cfg: &RuntimeConfig, auto_install: bool) -> Value {
    if health_ok() {
        return status_value(cfg);
    }
    if !guest_installed(cfg) {
        return json!({
            "ok": false,
            "error": "The Linux guest is not installed yet. Install it in Settings → Linux environment, then start the local model again.",
            "status": status_value(cfg),
        });
    }
    let model = model_path(cfg);
    if !model.is_file() {
        return json!({
            "ok": false,
            "error": "Import moch-fg270m-q8_0.gguf first (Settings → Mobile Control → Import model).",
            "status": status_value(cfg),
        });
    }
    if !looks_gguf(&model) {
        return json!({
            "ok": false,
            "error": "The imported file is not a GGUF model (magic missing).",
            "status": status_value(cfg),
        });
    }
    let mut server = server_present(cfg, true).or_else(|| probe_server_path(cfg));
    if server.is_none() && auto_install {
        let res = exec_in_guest(INSTALL_COMMAND, 600);
        if res.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            if let Ok(mut cache) = server_path_cache().lock() {
                *cache = None;
            }
            server = probe_server_path(cfg).or_else(|| known_server_path(cfg));
        }
        if server.is_none() {
            let stdout = res.get("stdout").and_then(|v| v.as_str()).unwrap_or("").trim();
            let stderr = res.get("stderr").and_then(|v| v.as_str()).unwrap_or("").trim();
            return json!({
                "ok": false,
                "error": INSTALL_HINT,
                "installStdout": truncate(stdout, 500),
                "installStderr": truncate(stderr, 500),
                "status": status_value(cfg),
            });
        }
    }
    if server.is_none() {
        return json!({
            "ok": false,
            "error": INSTALL_HINT,
            "status": status_value(cfg),
        });
    }
    let server_path = server.clone().unwrap_or_else(|| "llama-server".to_string());
    let pid = match spawn_server(cfg, &model, &server_path) {
        Ok(p) => p,
        Err(e) => return json!({"ok": false, "error": e, "status": status_value(cfg)}),
    };
    if let Ok(mut g) = last_exit_lock().lock() {
        *g = None;
    }
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        if health_ok() {
            break;
        }
        if !pid_alive(pid) {
            let detail = last_exit_lock()
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_else(|| "llama-server exited".to_string());
            return json!({
                "ok": false,
                "error": format!("llama-server exited before becoming ready: {detail}. {}", log_tail_hint(cfg)),
                "logTail": log_tail(cfg, 2500),
                "status": status_value(cfg),
            });
        }
        if Instant::now() >= deadline {
            let _ = stop_process(cfg);
            return json!({
                "ok": false,
                "error": "llama-server did not become healthy within 120 s.",
                "logTail": log_tail(cfg, 1200),
                "status": status_value(cfg),
            });
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    let mut out = status_value(cfg);
    out["started"] = json!(true);
    out["pid"] = json!(pid);
    out
}

fn truncate(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// Force-stop even when the native runtime config is unavailable (tests).
#[allow(dead_code)]
pub fn force_stop() {
    let pid = RUN_PID.swap(0, Ordering::SeqCst);
    if pid > 0 && pid_alive(pid) {
        kill_pid(pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gguf_magic_and_short_files() {
        let dir = std::env::temp_dir().join(format!("moch-runner-gguf-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let good = dir.join("good.gguf");
        fs::write(&good, b"GGUF\x03\x00\x00\x00").unwrap();
        assert!(looks_gguf(&good));
        let bad = dir.join("bad.gguf");
        fs::write(&bad, b"not a model").unwrap();
        assert!(!looks_gguf(&bad));
        let tiny = dir.join("tiny.gguf");
        fs::write(&tiny, b"GGUF").unwrap();
        assert!(!looks_gguf(&tiny));
        assert!(!looks_gguf(&dir.join("missing.gguf")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shell_quote_handles_apostrophes() {
        assert_eq!(shell_quote("/data/models/moch.gguf"), "'/data/models/moch.gguf'");
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[test]
    fn status_without_config_is_an_error_not_a_panic() {
        let out = status();
        assert!(out.get("ok").is_some(), "{out}");
    }

    #[test]
    fn truncate_is_char_safe() {
        assert_eq!(truncate("سلام عليكم", 4), "سلام");
        assert_eq!(truncate("abc", 99), "abc");
    }
}
