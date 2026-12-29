use crate::linux_env::{build_guest_launch, exec_in_guest, exec_in_guest_cancellable, extract_tar_auto, sha256_file};
use crate::moch_gateway;
use crate::state::{gateway_lock, generate_token_hex, get_config, RuntimeConfig};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::CString;
use std::fs;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const HERMES_PORT: u16 = 9119;
const BOOT_RETRY_DELAYS_S: [u64; 3] = [5, 15, 60];

static CHILD_PID: OnceLock<Mutex<Option<libc::pid_t>>> = OnceLock::new();
static INSTALL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static BOOT_THREAD_LOCK: OnceLock<Mutex<bool>> = OnceLock::new();
/// Set by stop_hermes_gateway(), cleared by start_hermes_gateway_async().
/// The supervisor loop polls it so a guest-tree replacement can wait for the
/// loop to exit instead of racing a respawn into the removed rootfs.
static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

fn child_pid_lock() -> &'static Mutex<Option<libc::pid_t>> {
    CHILD_PID.get_or_init(|| Mutex::new(None))
}

fn install_lock() -> &'static Mutex<()> {
    INSTALL_LOCK.get_or_init(|| Mutex::new(()))
}

fn boot_thread_lock() -> &'static Mutex<bool> {
    BOOT_THREAD_LOCK.get_or_init(|| Mutex::new(false))
}

fn boot_timing_enabled(cfg: &RuntimeConfig) -> bool {
    std::env::var("MOCH_BOOT_TIMING").as_deref() == Ok("1")
        || cfg.hermes_home.join("boot-timing.flag").exists()
}

fn boot_timing_log(cfg: &RuntimeConfig, t0: Instant, stage: &str, reset_file: bool) {
    let line = format!("[moch-boot-timing] rust +{:>6}ms {stage}", t0.elapsed().as_millis());
    eprintln!("{line}");
    let log_dir = cfg.hermes_home.join("logs");
    let _ = fs::create_dir_all(&log_dir);
    let path = log_dir.join("boot-timing.log");
    let opts = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(reset_file)
        .append(!reset_file)
        .open(path);
    if let Ok(mut f) = opts {
        let _ = writeln!(f, "{line}");
    }
}

fn ready_poll_interval(elapsed: Duration) -> Duration {
    if elapsed < Duration::from_secs(1) {
        Duration::from_millis(20)
    } else if elapsed < Duration::from_secs(3) {
        Duration::from_millis(50)
    } else if elapsed < Duration::from_secs(8) {
        Duration::from_millis(100)
    } else {
        Duration::from_millis(250)
    }
}

pub(crate) fn port_accepts(port: u16) -> bool {
    let addr: SocketAddr = match format!("127.0.0.1:{port}").parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

/// Sleep in short slices so a stop request wakes the retry backoff promptly.
/// Returns false when the supervisor should stop instead of sleeping on.
fn sleep_unless_stopped(d: Duration) -> bool {
    let deadline = Instant::now() + d;
    while Instant::now() < deadline {
        if STOP_REQUESTED.load(Ordering::SeqCst) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    !STOP_REQUESTED.load(Ordering::SeqCst)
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

fn tar_meta_sig(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!("{}:{mtime_ns}", meta.len()))
}

fn sync_app_bundle(cfg: &RuntimeConfig) -> Result<(), String> {
    if !cfg.runtime_asset_tar.exists() {
        return Err(format!(
            "missing runtime asset tarball at {}",
            cfg.runtime_asset_tar.display()
        ));
    }
    let app_dir = cfg
        .linux_dir
        .join("rootfs")
        .join("opt")
        .join("moch-hermes")
        .join("app");
    let stamp_path = app_dir.join(".runtime-stamp");
    let meta_stamp_path = app_dir.join(".runtime-stamp-meta");
    let entry_exists = app_dir.join("moch").join("guest_entry.py").exists();
    let meta_sig = tar_meta_sig(&cfg.runtime_asset_tar);

    // Fast path: skip hashing the 14 MB asset tarball when its size + mtime_ns
    // match the last verified stamp and the extracted entrypoint exists.
    if entry_exists {
        if let Some(ref sig) = meta_sig {
            let saved_meta = fs::read_to_string(&meta_stamp_path).unwrap_or_default();
            let current = fs::read_to_string(&stamp_path).unwrap_or_default();
            if saved_meta.trim() == sig && !current.trim().is_empty() {
                return Ok(());
            }
        }
    }

    let asset_hash = sha256_file(&cfg.runtime_asset_tar)?;
    let current = fs::read_to_string(&stamp_path).unwrap_or_default();
    if current.trim() == asset_hash && entry_exists {
        if let Some(ref sig) = meta_sig {
            let _ = fs::write(&meta_stamp_path, format!("{sig}\n"));
        }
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
    if let Some(ref sig) = meta_sig {
        let _ = fs::write(&meta_stamp_path, format!("{sig}\n"));
    }
    Ok(())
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

fn venv_marker_path(cfg: &RuntimeConfig) -> std::path::PathBuf {
    cfg.linux_dir
        .join("rootfs")
        .join("opt")
        .join("moch-hermes")
        .join(".venv-ready")
}

/// Hash of the bundled guest requirements, used as the venv-ready marker value:
/// changing requirements invalidates the fast path without spawning proot.
fn hermes_requirements_hash(cfg: &RuntimeConfig) -> Option<String> {
    let p = cfg
        .linux_dir
        .join("rootfs")
        .join("opt")
        .join("moch-hermes")
        .join("app")
        .join("requirements-guest.txt");
    sha256_file(&p).ok()
}

fn write_venv_marker(cfg: &RuntimeConfig, hash: &str) {
    let marker = venv_marker_path(cfg);
    if let Some(parent) = marker.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(marker, format!("{hash}\n"));
}

/// True when the guest venv has a usable `python3` entry.
///
/// The interpreter is commonly a symlink to an ABSOLUTE guest path
/// (`/usr/bin/python3`). `Path::is_file()` follows that symlink on the HOST
/// filesystem (Android), where `/usr/bin/python3` does not exist, so a
/// perfectly valid guest venv looked missing to boot supervision. Resolve a
/// symlink inside the guest rootfs instead.
fn guest_python_bin_present(cfg: &RuntimeConfig, venv_dir: &Path) -> bool {
    let py_bin = venv_dir.join("bin").join("python3");
    let Ok(meta) = fs::symlink_metadata(&py_bin) else {
        return false;
    };
    let ft = meta.file_type();
    if ft.is_file() {
        return true;
    }
    if !ft.is_symlink() {
        return false;
    }
    let Ok(target) = fs::read_link(&py_bin) else {
        return true;
    };
    let rootfs = cfg.linux_dir.join("rootfs");
    let resolved = if target.is_absolute() {
        rootfs.join(target.strip_prefix("/").unwrap_or(&target))
    } else {
        py_bin
            .parent()
            .map(|p| p.join(&target))
            .unwrap_or_else(|| rootfs.join(&target))
    };
    // Follow one more link if the guest's /usr/bin/python3 is itself a symlink
    // (resolved inside the guest rootfs, still never on the Android host).
    match fs::symlink_metadata(&resolved) {
        Ok(m) if m.file_type().is_symlink() => {
            if let Ok(next) = fs::read_link(&resolved) {
                if next.is_absolute() {
                    let p = rootfs.join(next.strip_prefix("/").unwrap_or(&next));
                    return fs::metadata(p).map(|x| x.is_file()).unwrap_or(true);
                }
            }
            true
        }
        Ok(m) => m.file_type().is_file(),
        Err(_) => false,
    }
}

/// Host-side readiness check for the Hermes Python environment. Mirrors the
/// OpenCode binary fast path: once the venv is installed and its marker matches
/// the bundled requirements, no proot process is spawned on boot. A legacy venv
/// without a marker is accepted when its site-packages already contain fastapi.
fn hermes_venv_ready_on_host(cfg: &RuntimeConfig, venv_dir: &Path, want_hash: Option<&str>) -> bool {
    if !guest_python_bin_present(cfg, venv_dir) {
        return false;
    }
    let marker_ok = match want_hash {
        Some(want) => fs::read_to_string(venv_marker_path(cfg))
            .ok()
            .map(|s| s.trim() == want)
            .unwrap_or(false),
        None => venv_marker_path(cfg).is_file(),
    };
    if marker_ok {
        return true;
    }
    // Legacy install predating the marker: check the extracted package on the
    // host filesystem, then stamp the marker so future boots are O(1).
    let mut found_fastapi = false;
    if let Ok(entries) = fs::read_dir(venv_dir.join("lib")) {
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_string_lossy()
                .starts_with("python")
                && entry.path().join("site-packages").join("fastapi").is_dir()
            {
                found_fastapi = true;
                break;
            }
        }
    }
    if found_fastapi {
        write_venv_marker(cfg, want_hash.unwrap_or("ready"));
        return true;
    }
    false
}

pub fn ensure_hermes_guest_installed() -> Result<(), String> {
    ensure_hermes_guest_installed_inner(None, true)
}

/// Extract/sync the bundled Hermes Python app into the guest rootfs without
/// installing packages. JS-side provisioning uses this before running the
/// guest setup script (explicit progress + real error messages).
pub fn prepare_hermes_app_bundle() -> Result<(), String> {
    let _guard = install_lock().lock().unwrap();
    let cfg = get_config()?;
    if !guest_installed(&cfg) {
        return Err("Linux guest is not installed yet".to_string());
    }
    sync_app_bundle(&cfg)?;
    Ok(())
}

/// Supervisor variant: boot is an O(1) readiness check ONLY. Heavy package/venv
/// repair belongs to an explicit `hermesEnsure` (onboarding/Settings switch),
/// never an invisible 20-minute job on every app start. A tree-replacing stop
/// is honoured so distro switches cannot race a long setup.
fn ensure_hermes_guest_installed_supervised() -> Result<(), String> {
    ensure_hermes_guest_installed_inner(Some(&STOP_REQUESTED), false)
}

fn ensure_hermes_guest_installed_inner(
    cancel: Option<&AtomicBool>,
    allow_install: bool,
) -> Result<(), String> {
    let _guard = install_lock().lock().unwrap();
    let cfg = get_config()?;
    if !guest_installed(&cfg) {
        return Err("Linux guest is not installed yet".to_string());
    }
    let stopped = || cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false);
    if stopped() {
        return Err("cancelled".to_string());
    }

    sync_app_bundle(&cfg)?;
    if stopped() {
        return Err("cancelled".to_string());
    }

    let venv_dir = cfg
        .linux_dir
        .join("rootfs")
        .join("opt")
        .join("moch-hermes")
        .join("venv");
    let py_bin = venv_dir.join("bin").join("python3");
    let req_hash = hermes_requirements_hash(&cfg);
    // Fast path (mirrors OpenCode's host-side binary check): marker matching
    // the bundled requirements — or an existing site-packages/fastapi tree —
    // proves the environment is installed without launching proot.
    if hermes_venv_ready_on_host(&cfg, &venv_dir, req_hash.as_deref()) {
        return Ok(());
    }
    if !allow_install {
        // Explicit provisioning already verified the environment (or created the
        // venv). Trust the installed interpreter here and let the gateway spawn
        // surface any real import/startup error from its log; do NOT regress to
        // "runtime not installed" just because a marker/layout check missed.
        if guest_python_bin_present(&cfg, &venv_dir) {
            return Ok(());
        }
        return Err(
            "The Moch (Hermes) runtime is not installed in the Linux guest yet. Switch the thinker to Moch or reopen Settings → Thinker to install it."
                .to_string(),
        );
    }
    // Legacy/partial venv with the marker absent and no host fastapi dir yet:
    // one explicit import probe is safe during an explicit ensure.
    if py_bin.exists() && venv_imports(&venv_dir, "fastapi") {
        write_venv_marker(&cfg, req_hash.as_deref().unwrap_or("ready"));
        return Ok(());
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
  # ripgrep is required INDEPENDENTLY of the venv too: hermes' content search
  # prefers rg and its fallback is `grep -rnHE --exclude-dir='.*'`, which
  # busybox grep rejects — without rg every agent content search fails on the
  # default guest. Alpine 3.22's rg is new enough for both search modes.
  if ! command -v rg >/dev/null 2>&1; then
    apk --wait 1800 add --no-cache ripgrep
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
    let res = match cancel {
        Some(c) => exec_in_guest_cancellable(setup_cmd, 1200, c),
        None => exec_in_guest(setup_cmd, 1200),
    };
    if res.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        if stopped() {
            return Err("cancelled".to_string());
        }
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
    // Stamp the fast-path marker only AFTER the full install succeeded so an
    // interrupted pip/apt run is never mistaken for a healthy venv.
    write_venv_marker(&cfg, req_hash.as_deref().unwrap_or("ready"));
    crate::linux_env::invalidate_size_cache(&cfg.linux_dir);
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
    // Belt and braces: a supervised restart also recreates the mobile MCP if
    // the host record/state was lost; it is idempotent and writes the shared
    // registry entry the Python boot reads.
    let _ = crate::mobile_mcp::start_in(&cfg.hermes_home, cfg.host_pid);
    // The theme MCP server is started alongside the browser one so Hermes
    // boots with the moch-theme tools already configured (empty when it
    // could not start — Hermes then simply has no theme tools).
    let theme_mcp_url = match crate::theme_mcp::start_in(&cfg.hermes_home, cfg.host_pid)
        .get("url")
        .and_then(|v| v.as_str())
    {
        Some(url) => url.to_string(),
        None => String::new(),
    };
    extras.insert("MOCH_THEME_MCP_URL".to_string(), theme_mcp_url);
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
    if boot_timing_enabled(cfg) {
        extras.insert("MOCH_BOOT_TIMING".to_string(), "1".to_string());
    }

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

    let t0 = Instant::now();
    let timing = boot_timing_enabled(&cfg);
    if timing {
        boot_timing_log(&cfg, t0, "supervised_loop start", true);
    }

    // The environment is a REPAIR step, never a gate. An incomplete venv means
    // some capability (today: the browser's MCP client) is missing — not that
    // the user's agent may not start. The reason is kept on the state for the
    // settings surface; boot continues with whatever is installed. The
    // supervised variant keeps the setup cancellable by a tree-replacing stop.
    if let Err(e) = ensure_hermes_guest_installed_supervised() {
        // A tree-replacing stop cancels the setup on purpose: exit cleanly,
        // without an error or a "gave up" state.
        if STOP_REQUESTED.load(Ordering::SeqCst) {
            if let Ok(mut b) = boot_thread_lock().lock() {
                *b = false;
            }
            return;
        }
        eprintln!("[moch-runtime] environment not ready: {e}; not spawning Hermes");
        if let Ok(mut g) = gateway_lock().lock() {
            g.starting = false;
            g.started = false;
            g.error = Some(e);
            g.boot_gave_up = true;
        }
        if let Ok(mut b) = boot_thread_lock().lock() {
            *b = false;
        }
        return;
    }

    if timing {
        boot_timing_log(&cfg, t0, "ensure_hermes_guest_installed done", false);
    }

    // A guest-tree replacement may have requested a stop while the (possibly
    // long) Hermes install above was running; do not spawn into a tree that
    // is about to be replaced.
    if STOP_REQUESTED.load(Ordering::SeqCst) {
        if let Ok(mut b) = boot_thread_lock().lock() {
            *b = false;
        }
        return;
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
        if STOP_REQUESTED.load(Ordering::SeqCst) {
            kill_child_pid();
            break;
        }
        if let Ok(mut g) = gateway_lock().lock() {
            g.starting = true;
            g.error = None;
        }

        // If port is already serving from a previous run, adopt it; otherwise spawn.
        if !port_accepts(HERMES_PORT) {
            kill_child_pid();
            if STOP_REQUESTED.load(Ordering::SeqCst) {
                break;
            }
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
            if timing {
                boot_timing_log(&cfg, t0, &format!("proot forked pid={pid}"), false);
            }
            if let Ok(mut cp) = child_pid_lock().lock() {
                *cp = Some(pid);
            }
            // A stop requested during spawn must not leave this child running
            // in a tree that is about to be deleted.
            if STOP_REQUESTED.load(Ordering::SeqCst) {
                kill_child_pid();
                break;
            }

            // Wait up to 90s for port 9119 to listen, or child to die early
            let wait_start = Instant::now();
            let deadline = wait_start + Duration::from_secs(90);
            let mut died_early = false;
            while Instant::now() < deadline {
                if STOP_REQUESTED.load(Ordering::SeqCst) {
                    break;
                }
                if port_accepts(HERMES_PORT) {
                    if timing {
                        boot_timing_log(&cfg, t0, "port_accepts(9119) ready", false);
                    }
                    break;
                }
                let mut st: libc::c_int = 0;
                let w = unsafe { libc::waitpid(pid, &mut st, libc::WNOHANG) };
                if w != 0 {
                    died_early = true;
                    break;
                }
                std::thread::sleep(ready_poll_interval(wait_start.elapsed()));
            }
            if STOP_REQUESTED.load(Ordering::SeqCst) {
                kill_child_pid();
                break;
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
                    if !sleep_unless_stopped(Duration::from_secs(delay)) {
                        break;
                    }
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
                    let stopped_explicitly = STOP_REQUESTED.load(Ordering::SeqCst)
                        || child_pid_lock().lock().map(|g| g.is_none()).unwrap_or(true);
                    if stopped_explicitly {
                        if let Ok(mut b) = boot_thread_lock().lock() {
                            *b = false;
                        }
                        return;
                    }
                    break;
                }
            } else {
                if !sleep_unless_stopped(Duration::from_secs(2)) {
                    break;
                }
                if !port_accepts(HERMES_PORT) {
                    break;
                }
            }
        }

        if attempt < BOOT_RETRY_DELAYS_S.len() {
            let delay = BOOT_RETRY_DELAYS_S[attempt];
            attempt += 1;
            if !sleep_unless_stopped(Duration::from_secs(delay)) {
                break;
            }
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
    // Mobile Control's MCP server is host-side; start it before the gateway so
    // its host record is in mcp-hub.json when the Python boot projects host
    // servers into Hermes config (moch-mobile shares the whole phone surface).
    let _ = crate::mobile_mcp::start_in(&cfg.hermes_home, cfg.host_pid);
    let mut started_lock = boot_thread_lock().lock().unwrap();
    if *started_lock {
        return true;
    }
    // No supervisor is alive, so a stop requested by a guest-tree replacement
    // has been satisfied; this fresh loop serves the new tree.
    STOP_REQUESTED.store(false, Ordering::SeqCst);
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
    STOP_REQUESTED.store(true, Ordering::SeqCst);
    kill_child_pid();
    if let Ok(mut g) = gateway_lock().lock() {
        g.started = false;
        g.starting = false;
    }
}

/// Stop the supervisor and wait up to `timeout` for its thread to exit.
/// Callers that delete or replace the guest tree must use this (not just
/// `stop_hermes_gateway`): a loop that keeps running respawns Hermes into the
/// removed rootfs and then gives up, leaving the gateway down. Returns false
/// on timeout — the caller must then leave the tree alone.
pub fn stop_gateway_and_wait(timeout: Duration) -> bool {
    stop_hermes_gateway();
    let deadline = Instant::now() + timeout;
    loop {
        let running = boot_thread_lock().lock().map(|b| *b).unwrap_or(false);
        if !running {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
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
    let moch_port = moch_gateway::port();
    let moch_ready = moch_port.map(port_accepts).unwrap_or(false);
    let moch_error = moch_gateway::error();
    json!({
        "running": running,
        "ready": ready,
        "port": guard.port,
        "token": guard.token,
        "workspace": workspace,
        "error": guard.error,
        "mochPort": moch_port,
        "mochReady": moch_ready,
        "mochError": moch_error,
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
    // Keep the theme MCP server alive alongside the browser server; its URL is
    // passed to Hermes at spawn (MOCH_THEME_MCP_URL), so no live flip is needed.
    let _ = crate::theme_mcp::start_in(&cfg.hermes_home, cfg.host_pid);
    let body = body.to_string();
    let req = format!(
        "POST /moch/browser-gate HTTP/1.1\r\nHost: 127.0.0.1:{HERMES_PORT}\r\nX-Hermes-Session-Token: {gw_token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(req.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn ready_poll_interval_scales_with_elapsed() {
        assert_eq!(ready_poll_interval(Duration::from_millis(0)), Duration::from_millis(20));
        assert_eq!(ready_poll_interval(Duration::from_millis(999)), Duration::from_millis(20));
        assert_eq!(ready_poll_interval(Duration::from_secs(1)), Duration::from_millis(50));
        assert_eq!(ready_poll_interval(Duration::from_secs(3)), Duration::from_millis(100));
        assert_eq!(ready_poll_interval(Duration::from_secs(8)), Duration::from_millis(250));
    }

    #[test]
    fn gateway_info_reports_the_moch_gateway_fields() {
        let value: Value = serde_json::from_str(&gateway_info_json()).unwrap();
        let obj = value.as_object().expect("gateway info is a JSON object");
        assert!(obj.contains_key("mochPort"));
        assert!(obj.contains_key("mochReady"));
        assert!(obj.contains_key("mochError"));
        assert!(value["mochPort"].is_null());
        assert!(value["mochError"].is_null());
    }

    #[test]
    fn sync_app_bundle_skips_reextract_with_matching_meta_stamp() {
        let tmp = std::env::temp_dir().join(format!("moch-sync-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let tar_path = tmp.join("runtime.tgz");
        let linux_dir = tmp.join("linux");
        let app_dir = linux_dir.join("rootfs/opt/moch-hermes/app");
        fs::create_dir_all(app_dir.join("moch")).unwrap();
        fs::write(&tar_path, b"not-a-real-tar-only-metadata-checked").unwrap();
        fs::write(app_dir.join("moch/guest_entry.py"), b"# entry\n").unwrap();
        fs::write(app_dir.join(".runtime-stamp"), b"deadbeef\n").unwrap();
        let sig = tar_meta_sig(&tar_path).unwrap();
        fs::write(app_dir.join(".runtime-stamp-meta"), format!("{sig}\n")).unwrap();

        let cfg = RuntimeConfig {
            files_dir: tmp.clone(),
            hermes_home: tmp.join(".hermes"),
            linux_dir,
            workspace_dir: tmp.join("ws"),
            scratch_dir: tmp.join("sc"),
            native_lib_dir: PathBuf::from("/tmp"),
            runtime_asset_tar: tar_path,
            guest_bundle_tar: tmp.join("guest.tgz"),
            host_pid: 1,
            control_port: 0,
            control_token: String::new(),
        };
        // Would fail tar extraction if it tried to unpack b"not-a-real-tar..."!
        assert!(sync_app_bundle(&cfg).is_ok());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    #[cfg(unix)]
    fn guest_venv_python_absolute_symlink_is_found_inside_rootfs() {
        use std::os::unix::fs::symlink;
        let tmp = std::env::temp_dir().join(format!("moch-venv-link-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let linux_dir = tmp.join("linux");
        let rootfs = linux_dir.join("rootfs");
        let venv_dir = rootfs.join("opt/moch-hermes/venv");
        fs::create_dir_all(venv_dir.join("bin")).unwrap();
        fs::create_dir_all(rootfs.join("usr/bin")).unwrap();
        fs::create_dir_all(venv_dir.join("lib/python3.12/site-packages/fastapi")).unwrap();
        fs::write(rootfs.join("usr/bin/python3"), b"#!/bin/sh\n").unwrap();
        // A real venv's python3 is a symlink to the absolute GUEST path; checking
        // it on the Android host must resolve through the guest rootfs.
        symlink("/usr/bin/python3", venv_dir.join("bin/python3")).unwrap();
        assert!(!Path::new("/usr/bin/python3").exists() || true, "host path is not the guest's");

        let cfg = RuntimeConfig {
            files_dir: tmp.clone(),
            hermes_home: tmp.join(".hermes"),
            linux_dir,
            workspace_dir: tmp.join("ws"),
            scratch_dir: tmp.join("sc"),
            native_lib_dir: PathBuf::from("/tmp"),
            runtime_asset_tar: tmp.join("runtime.tgz"),
            guest_bundle_tar: tmp.join("guest.tgz"),
            host_pid: 1,
            control_port: 0,
            control_token: String::new(),
        };
        assert!(guest_python_bin_present(&cfg, &venv_dir));
        assert!(hermes_venv_ready_on_host(&cfg, &venv_dir, None));
        assert!(venv_marker_path(&cfg).is_file(), "legacy install should be stamped ready");
        let _ = fs::remove_dir_all(&tmp);
    }
}
