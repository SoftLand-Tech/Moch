use crate::linux_env::{build_guest_launch, exec_in_guest, extract_tar_auto, sha256_file};
use crate::state::{gateway_lock, generate_token_hex, get_config, RuntimeConfig};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::CString;
use std::fs;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const HERMES_PORT: u16 = 9119;
const BOOT_RETRY_DELAYS_S: [u64; 3] = [5, 15, 60];

static CHILD_PID: OnceLock<Mutex<Option<libc::pid_t>>> = OnceLock::new();
static INSTALL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static BOOT_THREAD_LOCK: OnceLock<Mutex<bool>> = OnceLock::new();

fn child_pid_lock() -> &'static Mutex<Option<libc::pid_t>> {
    CHILD_PID.get_or_init(|| Mutex::new(None))
}

fn install_lock() -> &'static Mutex<()> {
    INSTALL_LOCK.get_or_init(|| Mutex::new(()))
}

fn boot_thread_lock() -> &'static Mutex<bool> {
    BOOT_THREAD_LOCK.get_or_init(|| Mutex::new(false))
}

fn port_accepts(port: u16) -> bool {
    let addr: SocketAddr = match format!("127.0.0.1:{port}").parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

pub fn load_or_mint_token(hermes_home: &Path) -> Result<String, String> {
    let token_file = hermes_home.join(".moch-gateway-token");
    if let Ok(text) = fs::read_to_string(&token_file) {
        let tok = text.trim().to_string();
        if !tok.is_empty() {
            return Ok(tok);
        }
    }
    if let Some(parent) = token_file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir token parent: {e}"))?;
    }
    let tok = generate_token_hex(24);
    fs::write(&token_file, format!("{tok}\n")).map_err(|e| format!("write token: {e}"))?;
    let _ = fs::set_permissions(&token_file, fs::Permissions::from_mode(0o600));
    Ok(tok)
}

pub fn guest_installed(cfg: &RuntimeConfig) -> bool {
    cfg.linux_dir.join("bin").join("proot").exists()
        && cfg
            .linux_dir
            .join("rootfs")
            .join("etc")
            .join("os-release")
            .exists()
}

fn sync_app_bundle(cfg: &RuntimeConfig) -> Result<(), String> {
    if !cfg.runtime_asset_tar.exists() {
        return Err(format!(
            "missing runtime asset tarball at {}",
            cfg.runtime_asset_tar.display()
        ));
    }
    let asset_hash = sha256_file(&cfg.runtime_asset_tar)?;
    let app_dir = cfg
        .linux_dir
        .join("rootfs")
        .join("opt")
        .join("moch-hermes")
        .join("app");
    let stamp_path = app_dir.join(".runtime-stamp");
    let current = fs::read_to_string(&stamp_path).unwrap_or_default();
    if current.trim() == asset_hash && app_dir.join("moch").join("guest_entry.py").exists() {
        return Ok(());
    }
    let staging = cfg
        .linux_dir
        .join("rootfs")
        .join("opt")
        .join("moch-hermes")
        .join("app_staging");
    let _ = fs::remove_dir_all(&staging);
    extract_tar_auto(&cfg.runtime_asset_tar, &staging)?;
    let _ = fs::remove_dir_all(&app_dir);
    fs::rename(&staging, &app_dir).map_err(|e| format!("rename app bundle: {e}"))?;
    fs::write(&stamp_path, format!("{asset_hash}\n"))
        .map_err(|e| format!("write runtime stamp: {e}"))?;
    Ok(())
}

/// Is `binary` (e.g. ``python3``) on the guest's PATH? Runs an existing guest,
/// never a bootstrap: a missing tool is a fact to report, not a failure.
fn guest_has(binary: &str) -> bool {
    exec_in_guest(&format!("command -v {binary} >/dev/null 2>&1 && echo yes"), 60)
        .get("stdout")
        .and_then(|v| v.as_str())
        .map(|v| v.contains("yes"))
        .unwrap_or(false)
}

/// The venv's Python imports `module` — the ONLY trustworthy marker that an
/// environment is complete. The requirements-file hash marked "we tried", so
/// an install killed by the 20-minute ceiling still counted as done.
fn venv_imports(venv_dir: &Path, module: &str) -> bool {
    if !venv_dir.join("bin").join("python3").exists() {
        return false;
    }
    exec_in_guest(
        &format!("/opt/moch-hermes/venv/bin/python3 -c 'import {module}' >/dev/null 2>&1 && echo yes"),
        120,
    )
    .get("stdout")
    .and_then(|v| v.as_str())
    .map(|v| v.contains("yes"))
    .unwrap_or(false)
}

pub fn ensure_hermes_guest_installed() -> Result<(), String> {
    let _guard = install_lock().lock().unwrap();
    let cfg = get_config()?;
    if !guest_installed(&cfg) {
        return Err("Linux guest is not installed yet".to_string());
    }

    sync_app_bundle(&cfg)?;

    let venv_dir = cfg
        .linux_dir
        .join("rootfs")
        .join("opt")
        .join("moch-hermes")
        .join("venv");
    let py_bin = venv_dir.join("bin").join("python3");
    // "Installed" = this venv's Python can import what Hermes needs. Not a
    // hash of the requirements file: that recorded an ATTEMPT, so an install
    // cut off by the time limit marked itself done and every later boot
    // skipped the repair.
    if py_bin.exists() && venv_imports(&venv_dir, "fastapi") {
        return Ok(());
    }
    // The venv builds from what the guest has: python3/pip/python3-venv.
    // Installing them needs a reachable package mirror; when there is none,
    // leave the guest exactly as it is and say so — the caller boots the
    // gateway anyway. Refusing here used to brick the agent on an air-gapped
    // or offline first launch.
    if !(guest_has("python3") && guest_has("pip3")) {
        return Err(
            "The Linux guest has no python3/pip yet and they could not be installed (the package mirror may be unreachable). Reconnect and use Settings → Update / reinstall environment."
                .to_string(),
        );
    }

    // Install python3/venv/pip if needed, create venv, install requirements,
    // compileall. Distro-aware: Ubuntu/Debian use apt; Alpine (the default
    // guest) has no apt — apk there, and its python3 lacks ensurepip so the
    // venv comes from py3-virtualenv instead of `python3 -m venv`.
    let setup_cmd = r#"set -e
if command -v apk >/dev/null 2>&1; then
  # bash is required INDEPENDENTLY of the venv below: hermes' command wrapper
  # speaks bash (`builtin`), the python-side shims exec /bin/bash directly,
  # and a stock Alpine minirootfs ships only busybox ash. Guests that already
  # have a valid venv marker skip the python3 check, so bash gets its own
  # guarded install.
  if ! command -v bash >/dev/null 2>&1; then
    apk --wait 1800 add --no-cache bash
  fi
  if ! command -v python3 >/dev/null 2>&1 || ! command -v pip3 >/dev/null 2>&1 || ! python3 -m virtualenv --version >/dev/null 2>&1; then
    apk --wait 1800 add --no-cache python3 py3-pip py3-virtualenv ca-certificates
  fi
  VENV="python3 -m virtualenv"
else
  if ! command -v python3 >/dev/null 2>&1 || ! python3 -m venv --help >/dev/null 2>&1 || ! python3 -m pip --version >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    apt-get install -y --no-install-recommends python3 python3-venv python3-pip ca-certificates
  fi
  VENV="python3 -m venv"
fi
if [ ! -x /opt/moch-hermes/venv/bin/python3 ]; then
  $VENV /opt/moch-hermes/venv || exit 3
fi
/opt/moch-hermes/venv/bin/pip install --no-cache-dir --prefer-binary -r /opt/moch-hermes/app/requirements-guest.txt
/opt/moch-hermes/venv/bin/python3 -m compileall -q /opt/moch-hermes/app/moch /opt/moch-hermes/app/hermes-src || true
"#;
    let res = exec_in_guest(setup_cmd, 1200);
    if res.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let err = res
            .get("stderr")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| res.get("error").and_then(|v| v.as_str()))
            .unwrap_or("failed installing Hermes Python environment inside Linux");
        let tail: String = err
            .chars()
            .rev()
            .take(800)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        return Err(tail);
    }
    // No marker is written: the next call's `venv_imports` check is the marker,
    // and it reflects what actually landed on disk.
    Ok(())
}

fn spawn_hermes_proot(cfg: &RuntimeConfig, token: &str) -> Result<libc::pid_t, String> {
    let mut extras = HashMap::new();
    extras.insert(
        "HERMES_HOME".to_string(),
        cfg.hermes_home.to_string_lossy().to_string(),
    );
    extras.insert(
        "MOCH_WORKSPACE".to_string(),
        cfg.workspace_dir.to_string_lossy().to_string(),
    );
    extras.insert("MOCH_IN_PROOT".to_string(), "1".to_string());
    extras.insert("MOCH_HOST_PID".to_string(), cfg.host_pid.to_string());
    // The browser MCP server is started BEFORE this child exists, so Hermes
    // boots with the browser already configured (no warm-up window, no live
    // flip needed on a cold start). Empty when it could not start: Hermes
    // then simply has no browser tools.
    let mcp_url = match crate::browser_mcp::start_in(&cfg.hermes_home, cfg.host_pid)
        .get("url")
        .and_then(|v| v.as_str())
    {
        Some(url) => url.to_string(),
        None => String::new(),
    };
    extras.insert("MOCH_BROWSER_MCP_URL".to_string(), mcp_url);
    extras.insert(
        "MOCH_CONTROL_URL".to_string(),
        format!("http://127.0.0.1:{}", cfg.control_port),
    );
    extras.insert("MOCH_CONTROL_TOKEN".to_string(), cfg.control_token.clone());
    extras.insert(
        "HERMES_DASHBOARD_SESSION_TOKEN".to_string(),
        token.to_string(),
    );
    extras.insert("HERMES_SERVE_HEADLESS".to_string(), "1".to_string());
    extras.insert("HERMES_DESKTOP".to_string(), "1".to_string());
    extras.insert("MOCH_FLEET".to_string(), "1".to_string());
    extras.insert(
        "PYTHONPATH".to_string(),
        "/opt/moch-hermes/app:/opt/moch-hermes/app/hermes-src".to_string(),
    );
    extras.insert("PYTHONUNBUFFERED".to_string(), "1".to_string());
    extras.insert(
        "MOCH_HERMES_PORT".to_string(),
        HERMES_PORT.to_string(),
    );

    let (argv, env) = build_guest_launch(
        cfg,
        &[
            "/opt/moch-hermes/venv/bin/python3",
            "-m",
            "moch.guest_entry",
        ],
        None,
        Some(&extras),
    )?;

    let log_dir = cfg.hermes_home.join("logs");
    let _ = fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("hermes-guest.log");

    let c_prog = CString::new(argv[0].as_str()).map_err(|_| "invalid argv[0]".to_string())?;
    let c_args: Vec<CString> = argv
        .iter()
        .map(|s| CString::new(s.as_str()).map_err(|_| "NUL in argv".to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    let mut arg_ptrs: Vec<*const libc::c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
    arg_ptrs.push(std::ptr::null());

    let c_envs: Vec<CString> = env
        .iter()
        .filter_map(|(k, v)| CString::new(format!("{k}={v}")).ok())
        .collect();
    let mut env_ptrs: Vec<*const libc::c_char> = c_envs.iter().map(|s| s.as_ptr()).collect();
    env_ptrs.push(std::ptr::null());

    let c_log = CString::new(log_path.to_string_lossy().as_ref())
        .map_err(|_| "invalid log path".to_string())?;
    let c_null = CString::new("/dev/null").unwrap();

    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(format!("fork failed: {}", std::io::Error::last_os_error()));
    }
    if pid == 0 {
        unsafe {
            libc::setsid();
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            let null_fd = libc::open(c_null.as_ptr(), libc::O_RDONLY);
            if null_fd >= 0 {
                libc::dup2(null_fd, libc::STDIN_FILENO);
                if null_fd > 2 {
                    libc::close(null_fd);
                }
            }
            let log_fd = libc::open(
                c_log.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC,
                0o644,
            );
            if log_fd >= 0 {
                libc::dup2(log_fd, libc::STDOUT_FILENO);
                libc::dup2(log_fd, libc::STDERR_FILENO);
                if log_fd > 2 {
                    libc::close(log_fd);
                }
            }
            let max_fd = libc::sysconf(libc::_SC_OPEN_MAX);
            let limit = if max_fd > 3 && max_fd < 4096 { max_fd } else { 1024 };
            for fd in 3..limit {
                libc::close(fd as libc::c_int);
            }
            libc::execve(c_prog.as_ptr(), arg_ptrs.as_ptr(), env_ptrs.as_ptr());
            libc::_exit(127);
        }
    }
    Ok(pid)
}

fn kill_child_pid() {
    if let Ok(mut guard) = child_pid_lock().lock() {
        if let Some(pid) = guard.take() {
            unsafe {
                libc::kill(-pid, libc::SIGTERM);
                libc::kill(pid, libc::SIGTERM);
                std::thread::sleep(Duration::from_millis(200));
                libc::kill(-pid, libc::SIGKILL);
                libc::kill(pid, libc::SIGKILL);
                let mut st: libc::c_int = 0;
                libc::waitpid(pid, &mut st, libc::WNOHANG);
            }
        }
    }
}

fn read_guest_versions(cfg: &RuntimeConfig) -> (Option<String>, Option<String>) {
    let vendor_path = cfg
        .linux_dir
        .join("rootfs")
        .join("opt")
        .join("moch-hermes")
        .join("app")
        .join("hermes-src")
        .join("VENDOR.json");
    let hermes_v = fs::read_to_string(vendor_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(|s| s.to_string()));
    let py_v = Some("3.12 (proot)".to_string());
    (py_v, hermes_v)
}

fn supervised_loop() {
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => {
            if let Ok(mut g) = gateway_lock().lock() {
                g.starting = false;
                g.error = Some(e);
                g.boot_gave_up = true;
            }
            if let Ok(mut b) = boot_thread_lock().lock() {
                *b = false;
            }
            return;
        }
    };

    // The environment is a REPAIR step, never a gate. An incomplete venv means
    // some capability (today: the browser's MCP client) is missing — not that
    // the user's agent may not start. The reason is kept on the state for the
    // settings surface; boot continues with whatever is installed.
    if let Err(e) = ensure_hermes_guest_installed() {
        if let Ok(mut g) = gateway_lock().lock() {
            g.warning = Some(format!("environment incomplete: {e}"));
        }
        eprintln!("[moch-runtime] environment install incomplete: {e}; booting the gateway anyway");
    }

    let token = match load_or_mint_token(&cfg.hermes_home) {
        Ok(t) => t,
        Err(e) => {
            if let Ok(mut g) = gateway_lock().lock() {
                g.starting = false;
                g.error = Some(e);
                g.boot_gave_up = true;
            }
            if let Ok(mut b) = boot_thread_lock().lock() {
                *b = false;
            }
            return;
        }
    };

    let (py_v, hermes_v) = read_guest_versions(&cfg);
    if let Ok(mut g) = gateway_lock().lock() {
        g.port = Some(HERMES_PORT);
        g.token = Some(token.clone());
        g.python_version = py_v;
        g.hermes_version = hermes_v;
    }

    let mut attempt = 0usize;
    loop {
        if let Ok(mut g) = gateway_lock().lock() {
            g.starting = true;
            g.error = None;
        }

        // If port is already serving from a previous run, adopt it; otherwise spawn.
        if !port_accepts(HERMES_PORT) {
            kill_child_pid();
            let pid = match spawn_hermes_proot(&cfg, &token) {
                Ok(p) => p,
                Err(e) => {
                    if let Ok(mut g) = gateway_lock().lock() {
                        g.starting = false;
                        g.error = Some(e);
                        g.boot_gave_up = true;
                    }
                    break;
                }
            };
            if let Ok(mut cp) = child_pid_lock().lock() {
                *cp = Some(pid);
            }

            // Wait up to 90s for port 9119 to listen, or child to die early
            let deadline = Instant::now() + Duration::from_secs(90);
            let mut died_early = false;
            while Instant::now() < deadline {
                if port_accepts(HERMES_PORT) {
                    break;
                }
                let mut st: libc::c_int = 0;
                let w = unsafe { libc::waitpid(pid, &mut st, libc::WNOHANG) };
                if w != 0 {
                    died_early = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }

            if died_early || !port_accepts(HERMES_PORT) {
                let tail = fs::read_to_string(cfg.hermes_home.join("logs").join("hermes-guest.log"))
                    .unwrap_or_default();
                let last_lines: Vec<&str> = tail.lines().rev().take(6).collect();
                let msg = if last_lines.is_empty() {
                    "Hermes gateway in Linux did not start".to_string()
                } else {
                    last_lines.into_iter().rev().collect::<Vec<_>>().join("\n")
                };
                if attempt < BOOT_RETRY_DELAYS_S.len() {
                    let delay = BOOT_RETRY_DELAYS_S[attempt];
                    attempt += 1;
                    std::thread::sleep(Duration::from_secs(delay));
                    continue;
                }
                if let Ok(mut g) = gateway_lock().lock() {
                    g.starting = false;
                    g.started = false;
                    g.error = Some(msg);
                    g.boot_gave_up = true;
                }
                break;
            }
        }

        if let Ok(mut g) = gateway_lock().lock() {
            g.starting = false;
            g.started = true;
            g.error = None;
            g.boot_gave_up = false;
        }

        // Watch child while alive; if we didn't spawn it (adopted), watch port.
        loop {
            let pid_opt = child_pid_lock().lock().ok().and_then(|g| *g);
            if let Some(pid) = pid_opt {
                let mut st: libc::c_int = 0;
                let w = unsafe { libc::waitpid(pid, &mut st, 0) };
                if w != 0 {
                    // Check if we were explicitly stopped
                    let stopped_explicitly = child_pid_lock().lock().map(|g| g.is_none()).unwrap_or(true);
                    if stopped_explicitly {
                        if let Ok(mut b) = boot_thread_lock().lock() {
                            *b = false;
                        }
                        return;
                    }
                    break;
                }
            } else {
                std::thread::sleep(Duration::from_secs(2));
                if !port_accepts(HERMES_PORT) {
                    break;
                }
            }
        }

        if attempt < BOOT_RETRY_DELAYS_S.len() {
            let delay = BOOT_RETRY_DELAYS_S[attempt];
            attempt += 1;
            std::thread::sleep(Duration::from_secs(delay));
        } else {
            if let Ok(mut g) = gateway_lock().lock() {
                g.started = false;
                g.starting = false;
                g.error = Some("Hermes gateway exited repeatedly".to_string());
                g.boot_gave_up = true;
            }
            break;
        }
    }

    if let Ok(mut b) = boot_thread_lock().lock() {
        *b = false;
    }
}

pub fn start_hermes_gateway_async() -> bool {
    let cfg = match get_config() {
        Ok(c) => c,
        Err(_) => return false,
    };
    if !guest_installed(&cfg) {
        return false;
    }
    let mut started_lock = boot_thread_lock().lock().unwrap();
    if *started_lock {
        return true;
    }
    if let Ok(mut g) = gateway_lock().lock() {
        g.starting = true;
        g.error = None;
        g.boot_gave_up = false;
    }
    *started_lock = true;
    std::thread::spawn(supervised_loop);
    true
}

pub fn stop_hermes_gateway() {
    kill_child_pid();
    if let Ok(mut g) = gateway_lock().lock() {
        g.started = false;
        g.starting = false;
    }
}

pub fn status_json() -> String {
    let cfg = get_config().ok();
    let (py_v, hermes_v) = cfg
        .as_ref()
        .map(read_guest_versions)
        .unwrap_or((None, None));
    let running = port_accepts(HERMES_PORT)
        || gateway_lock()
            .lock()
            .map(|g| g.started || g.starting)
            .unwrap_or(false);
    json!({
        "running": running,
        "pythonVersion": py_v,
        "hermesVersion": hermes_v
    })
    .to_string()
}

pub fn gateway_info_json() -> String {
    let cfg = get_config().ok();
    let workspace = cfg
        .as_ref()
        .map(|c| c.workspace_dir.to_string_lossy().to_string());
    let port_up = port_accepts(HERMES_PORT);
    let mut guard = gateway_lock().lock().unwrap();
    if port_up && !guard.started && !guard.boot_gave_up {
        guard.started = true;
        guard.starting = false;
        guard.error = None;
    }
    if guard.port.is_none() {
        guard.port = Some(HERMES_PORT);
    }
    if guard.token.is_none() {
        if let Some(ref c) = cfg {
            if let Ok(tok) = load_or_mint_token(&c.hermes_home) {
                guard.token = Some(tok);
            }
        }
    }
    let running = (guard.started || guard.starting) && guard.error.is_none();
    let ready = guard.started && port_up;
    json!({
        "running": running,
        "ready": ready,
        "port": guard.port,
        "token": guard.token,
        "workspace": workspace,
        "error": guard.error,
        "warning": guard.warning,
    })
    .to_string()
}

pub fn notify_browser_gate(active: bool, port: u16, token: &str) {
    let cfg = match get_config() {
        Ok(c) => c,
        Err(_) => return,
    };
    let gw_token = load_or_mint_token(&cfg.hermes_home).unwrap_or_default();
    let addr: SocketAddr = match format!("127.0.0.1:{HERMES_PORT}").parse() {
        Ok(a) => a,
        Err(_) => return,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_secs(2)) {
        Ok(s) => s,
        Err(_) => return,
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut body = json!({
        "active": active,
        "port": port,
        "token": token,
    });
    // The live half of the browser hand-off: the relay is up, so make sure the
    // MCP server is too and tell the gateway where it is. It applies the URL
    // idempotently (config + live-session refresh), so the per-second retry
    // loop in BrowserRelayModule costs nothing once the first call landed.
    if active {
        if let Some(url) = crate::browser_mcp::start_in(&cfg.hermes_home, cfg.host_pid)
            .get("url")
            .and_then(|v| v.as_str())
        {
            body["mcp_url"] = json!(url);
        }
    }
    let body = body.to_string();
    let req = format!(
        "POST /moch/browser-gate HTTP/1.1\r\nHost: 127.0.0.1:{HERMES_PORT}\r\nX-Hermes-Session-Token: {gw_token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(req.as_bytes());
}
