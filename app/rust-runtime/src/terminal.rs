use crate::linux_env::{build_guest_launch, guest_shell_path};
use crate::state::get_config;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::ffi::CString;
use std::os::fd::{FromRawFd, RawFd};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const DRAIN_MAX_CHUNKS: usize = 32;
const DRAIN_MAX_BYTES: usize = 256 * 1024;
const REPLAY_MAX_BYTES: usize = 64 * 1024;
const PENDING_MAX_BYTES: usize = 256 * 1024;
const READ_SIZE: usize = 4096;
pub const LEGACY_SESSION_ID: &str = "__default__";

struct PtySessionInner {
    pid: Option<libc::pid_t>,
    master_fd: Option<RawFd>,
    chunks: VecDeque<Vec<u8>>,
    chunks_bytes: usize,
    replay: VecDeque<Vec<u8>>,
    replay_bytes: usize,
    dead: bool,
    cols: u16,
    rows: u16,
    gen: u64,
}

impl PtySessionInner {
    fn new() -> Self {
        Self {
            pid: None,
            master_fd: None,
            chunks: VecDeque::new(),
            chunks_bytes: 0,
            replay: VecDeque::new(),
            replay_bytes: 0,
            dead: true,
            cols: 80,
            rows: 24,
            gen: 0,
        }
    }

    fn bank(&mut self, data: Vec<u8>) {
        self.chunks_bytes += data.len();
        self.chunks.push_back(data.clone());
        while self.chunks_bytes > PENDING_MAX_BYTES && self.chunks.len() > 1 {
            if let Some(old) = self.chunks.pop_front() {
                self.chunks_bytes = self.chunks_bytes.saturating_sub(old.len());
            }
        }
        self.replay_bytes += data.len();
        self.replay.push_back(data);
        while self.replay_bytes > REPLAY_MAX_BYTES && !self.replay.is_empty() {
            let overflow = self.replay_bytes - REPLAY_MAX_BYTES;
            if let Some(head) = self.replay.front_mut() {
                if head.len() <= overflow {
                    let removed = head.len();
                    self.replay.pop_front();
                    self.replay_bytes = self.replay_bytes.saturating_sub(removed);
                } else {
                    head.drain(..overflow);
                    self.replay_bytes = self.replay_bytes.saturating_sub(overflow);
                }
            }
        }
    }

    fn clear_buffers(&mut self) {
        self.chunks.clear();
        self.chunks_bytes = 0;
        self.replay.clear();
        self.replay_bytes = 0;
    }

    fn check_alive(&mut self) -> bool {
        if self.dead {
            return false;
        }
        let Some(pid) = self.pid else {
            self.dead = true;
            return false;
        };
        let mut status: libc::c_int = 0;
        let rc = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        if rc == 0 {
            true
        } else {
            self.dead = true;
            self.pid = None;
            false
        }
    }

    fn close_proc_and_fd(&mut self) {
        self.dead = true;
        self.gen = self.gen.wrapping_add(1);
        if let Some(fd) = self.master_fd.take() {
            unsafe { libc::close(fd) };
        }
        if let Some(pid) = self.pid.take() {
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
                libc::kill(pid, libc::SIGKILL);
                let mut status: libc::c_int = 0;
                libc::waitpid(pid, &mut status, libc::WNOHANG);
            }
        }
    }
}

static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<Mutex<PtySessionInner>>>>> = OnceLock::new();

fn sessions_map() -> &'static Mutex<HashMap<String, Arc<Mutex<PtySessionInner>>>> {
    SESSIONS.get_or_init(|| {
        let mut m = HashMap::new();
        m.insert(
            LEGACY_SESSION_ID.to_string(),
            Arc::new(Mutex::new(PtySessionInner::new())),
        );
        Mutex::new(m)
    })
}

fn normalize_session_id(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() || s.len() > 64 || s == "." || s == ".." {
        return None;
    }
    if s.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
    {
        Some(s.to_string())
    } else {
        None
    }
}

fn public_session_id(raw: &str) -> Option<String> {
    let s = normalize_session_id(raw)?;
    if s == LEGACY_SESSION_ID {
        None
    } else {
        Some(s)
    }
}

fn lookup_session(sid: &str) -> Option<Arc<Mutex<PtySessionInner>>> {
    sessions_map().lock().ok()?.get(sid).cloned()
}

fn get_or_create_session(sid: &str) -> Arc<Mutex<PtySessionInner>> {
    let mut map = sessions_map().lock().unwrap();
    map.entry(sid.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(PtySessionInner::new())))
        .clone()
}

fn open_pty_pair() -> Result<(RawFd, RawFd), String> {
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("openpty failed: {err}"));
    }
    Ok((master, slave))
}

fn set_winsize(fd: RawFd, cols: u16, rows: u16) {
    let ws = libc::winsize {
        ws_row: rows.max(1),
        ws_col: cols.max(1),
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    unsafe {
        libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws);
    }
}

pub fn pty_available() -> bool {
    match open_pty_pair() {
        Ok((m, s)) => {
            unsafe {
                libc::close(m);
                libc::close(s);
            }
            true
        }
        Err(_) => false,
    }
}

fn spawn_pty_process(
    argv: &[String],
    env: &HashMap<String, String>,
    cols: u16,
    rows: u16,
) -> Result<(libc::pid_t, RawFd), String> {
    let (master, slave) = open_pty_pair()?;
    set_winsize(slave, cols, rows);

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

    let pid = unsafe { libc::fork() };
    if pid < 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        return Err(format!("fork failed: {err}"));
    }
    if pid == 0 {
        unsafe {
            libc::close(master);
            libc::setsid();
            libc::ioctl(slave, libc::TIOCSCTTY as _, 0);
            libc::dup2(slave, libc::STDIN_FILENO);
            libc::dup2(slave, libc::STDOUT_FILENO);
            libc::dup2(slave, libc::STDERR_FILENO);
            if slave > 2 {
                libc::close(slave);
            }
            // Close any leftover descriptors >= 3
            let max_fd = libc::sysconf(libc::_SC_OPEN_MAX);
            let limit = if max_fd > 3 && max_fd < 4096 { max_fd } else { 1024 };
            for fd in 3..limit {
                libc::close(fd as libc::c_int);
            }
            libc::execve(c_prog.as_ptr(), arg_ptrs.as_ptr(), env_ptrs.as_ptr());
            libc::_exit(127);
        }
    }
    unsafe {
        libc::close(slave);
    }
    Ok((pid, master))
}

fn spawn_reader_thread(session: Arc<Mutex<PtySessionInner>>, master_fd: RawFd, pid: libc::pid_t, gen: u64) {
    std::thread::spawn(move || {
        let mut buf = [0u8; READ_SIZE];
        loop {
            {
                let guard = session.lock().unwrap();
                if guard.gen != gen {
                    break;
                }
            }
            let mut pfd = libc::pollfd {
                fd: master_fd,
                events: libc::POLLIN,
                revents: 0,
            };
            let prc = unsafe { libc::poll(&mut pfd, 1, 500) };
            if prc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if prc == 0 {
                let mut status: libc::c_int = 0;
                let w = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
                if w != 0 {
                    break;
                }
                continue;
            }
            let n = unsafe { libc::read(master_fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) };
            if n <= 0 {
                break;
            }
            let data = buf[..n as usize].to_vec();
            let mut guard = session.lock().unwrap();
            if guard.gen == gen {
                guard.bank(data);
            }
        }
        let mut guard = session.lock().unwrap();
        if guard.gen == gen {
            guard.dead = true;
            let mut status: libc::c_int = 0;
            unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        }
    });
}

pub fn start_session_internal(
    session_id: &str,
    cwd: Option<&str>,
    cols: u16,
    rows: u16,
    allow_legacy: bool,
) -> serde_json::Value {
    let sid = if allow_legacy {
        normalize_session_id(session_id)
    } else {
        public_session_id(session_id)
    };
    let Some(sid) = sid else {
        return json!({ "ok": false, "error": "invalid session id" });
    };
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": e }),
    };

    let session = get_or_create_session(&sid);
    let mut guard = session.lock().unwrap();
    if guard.check_alive() {
        return json!({ "ok": true, "already_running": true });
    }
    guard.close_proc_and_fd();
    if !pty_available() {
        return json!({ "ok": false, "error": "pty unavailable on this device" });
    }
    let mut extra = HashMap::new();
    extra.insert("TERM".to_string(), "xterm-256color".to_string());
    // Legacy sessions host the typed OpenCode launch (_type_hidden_launch).
    // ash has no HISTCONTROL, so the hidden "export OPENCODE_PASSWORD=…" line
    // would land in /root/.ash_history there; both ash and bash honour
    // $HISTFILE, so point the legacy shell's history at /dev/null. User tabs
    // are public sessions — their history is untouched.
    if allow_legacy {
        extra.insert("HISTFILE".to_string(), "/dev/null".to_string());
    }
    // The guest's own shell: /bin/bash on Ubuntu/Debian, /bin/sh (busybox ash)
    // on Alpine — never hardcode either (an Alpine terminal died at execve).
    let shell = guest_shell_path(&cfg.linux_dir.join("rootfs"));
    let (argv, env) = match build_guest_launch(&cfg, &[shell, "-i"], cwd, Some(&extra)) {
        Ok(v) => v,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    let cols_n = if cols == 0 { 80 } else { cols };
    let rows_n = if rows == 0 { 24 } else { rows };
    let (pid, master_fd) = match spawn_pty_process(&argv, &env, cols_n, rows_n) {
        Ok(v) => v,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    guard.clear_buffers();
    guard.pid = Some(pid);
    guard.master_fd = Some(master_fd);
    guard.dead = false;
    guard.cols = cols_n;
    guard.rows = rows_n;
    guard.gen = guard.gen.wrapping_add(1);
    let gen = guard.gen;
    drop(guard);

    spawn_reader_thread(session, master_fd, pid, gen);
    json!({ "ok": true, "already_running": false })
}

pub fn write_session_internal(session_id: &str, data_b64: &str, allow_legacy: bool) -> serde_json::Value {
    let sid = if allow_legacy {
        normalize_session_id(session_id)
    } else {
        public_session_id(session_id)
    };
    let Some(sid) = sid else {
        return json!({ "ok": false, "error": "invalid session id" });
    };
    let Ok(data) = B64.decode(data_b64) else {
        return json!({ "ok": false, "error": "bad base64" });
    };
    let Some(session) = lookup_session(&sid) else {
        return json!({ "ok": false, "error": "unknown session" });
    };
    let mut guard = session.lock().unwrap();
    if !guard.check_alive() {
        return json!({ "ok": false, "error": "terminal not running" });
    }
    let Some(fd) = guard.master_fd else {
        return json!({ "ok": false, "error": "terminal not running" });
    };
    let mut written = 0usize;
    while written < data.len() {
        let rc = unsafe {
            libc::write(
                fd,
                data[written..].as_ptr() as *const libc::c_void,
                data.len() - written,
            )
        };
        if rc <= 0 {
            let err = std::io::Error::last_os_error();
            return json!({ "ok": false, "error": format!("write: {err}") });
        }
        written += rc as usize;
    }
    json!({ "ok": true, "bytes": data.len() })
}

pub fn drain_session_internal(session_id: &str, allow_legacy: bool) -> serde_json::Value {
    let sid = if allow_legacy {
        normalize_session_id(session_id)
    } else {
        public_session_id(session_id)
    };
    let Some(sid) = sid else {
        return json!({ "ok": false, "error": "invalid session id", "chunks": [], "alive": false });
    };
    let Some(session) = lookup_session(&sid) else {
        return json!({ "ok": true, "chunks": [], "alive": false });
    };
    let mut guard = session.lock().unwrap();
    let mut out = Vec::new();
    let mut taken = 0usize;
    while !guard.chunks.is_empty() && out.len() < DRAIN_MAX_CHUNKS && taken < DRAIN_MAX_BYTES {
        if let Some(raw) = guard.chunks.pop_front() {
            guard.chunks_bytes = guard.chunks_bytes.saturating_sub(raw.len());
            taken += raw.len();
            out.push(B64.encode(&raw));
        }
    }
    let alive = guard.check_alive();
    json!({ "ok": true, "chunks": out, "alive": alive })
}

pub fn replay_session_internal(session_id: &str, allow_legacy: bool) -> serde_json::Value {
    let sid = if allow_legacy {
        normalize_session_id(session_id)
    } else {
        public_session_id(session_id)
    };
    let Some(sid) = sid else {
        return json!({ "ok": false, "error": "invalid session id", "chunk": "", "alive": false });
    };
    let Some(session) = lookup_session(&sid) else {
        return json!({ "ok": true, "chunk": "", "alive": false });
    };
    let mut guard = session.lock().unwrap();
    let total: usize = guard.replay.iter().map(|c| c.len()).sum();
    let mut blob = Vec::with_capacity(total);
    for c in &guard.replay {
        blob.extend_from_slice(c);
    }
    guard.chunks.clear();
    guard.chunks_bytes = 0;
    let alive = guard.check_alive();
    json!({ "ok": true, "chunk": B64.encode(&blob), "alive": alive })
}

pub fn clear_session_internal(session_id: &str, allow_legacy: bool) -> serde_json::Value {
    let sid = if allow_legacy {
        normalize_session_id(session_id)
    } else {
        public_session_id(session_id)
    };
    let Some(sid) = sid else {
        return json!({ "ok": false, "error": "invalid session id" });
    };
    if let Some(session) = lookup_session(&sid) {
        let mut guard = session.lock().unwrap();
        guard.clear_buffers();
    }
    json!({ "ok": true })
}

pub fn resize_session_internal(
    session_id: &str,
    cols: u16,
    rows: u16,
    allow_legacy: bool,
) -> serde_json::Value {
    let sid = if allow_legacy {
        normalize_session_id(session_id)
    } else {
        public_session_id(session_id)
    };
    let Some(sid) = sid else {
        return json!({ "ok": false, "error": "invalid session id" });
    };
    let Some(session) = lookup_session(&sid) else {
        return json!({ "ok": false, "error": "unknown session" });
    };
    let mut guard = session.lock().unwrap();
    if !guard.check_alive() {
        return json!({ "ok": false, "error": "terminal not running" });
    }
    let Some(fd) = guard.master_fd else {
        return json!({ "ok": false, "error": "terminal not running" });
    };
    let c = if cols == 0 { 80 } else { cols };
    let r = if rows == 0 { 24 } else { rows };
    guard.cols = c;
    guard.rows = r;
    set_winsize(fd, c, r);
    json!({ "ok": true, "cols": c, "rows": r })
}

pub fn kill_session_internal(session_id: &str, allow_legacy: bool) -> serde_json::Value {
    let sid = if allow_legacy {
        normalize_session_id(session_id)
    } else {
        public_session_id(session_id)
    };
    let Some(sid) = sid else {
        return json!({ "ok": false, "error": "invalid session id" });
    };
    if let Some(session) = lookup_session(&sid) {
        let mut guard = session.lock().unwrap();
        guard.close_proc_and_fd();
        guard.clear_buffers();
    }
    if sid != LEGACY_SESSION_ID {
        if let Ok(mut map) = sessions_map().lock() {
            map.remove(&sid);
        }
    }
    json!({ "ok": true })
}

pub fn is_legacy_running() -> bool {
    if let Some(session) = lookup_session(LEGACY_SESSION_ID) {
        if let Ok(mut guard) = session.lock() {
            return guard.check_alive();
        }
    }
    false
}

pub fn probe() -> serde_json::Value {
    let pty_ok = pty_available();
    if !pty_ok {
        return json!({ "pty": false, "guest": false, "shell": false, "error": "pty unavailable on this device" });
    }
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({ "pty": true, "guest": false, "shell": false, "error": e }),
    };
    let guest_ok = cfg.linux_dir.join("bin").join("proot").exists()
        && cfg.linux_dir.join("rootfs").join("etc").join("os-release").exists();
    if !guest_ok {
        return json!({ "pty": true, "guest": false, "shell": false, "error": "guest not bootstrapped" });
    }
    let mut extra = HashMap::new();
    extra.insert("TERM".to_string(), "xterm-256color".to_string());
    let shell = guest_shell_path(&cfg.linux_dir.join("rootfs"));
    let (argv, env) = match build_guest_launch(&cfg, &[shell, "-i"], None, Some(&extra)) {
        Ok(v) => v,
        Err(e) => return json!({ "pty": true, "guest": true, "shell": false, "error": e }),
    };
    let (pid, m) = match spawn_pty_process(&argv, &env, 80, 24) {
        Ok(v) => v,
        Err(e) => return json!({ "pty": true, "guest": true, "shell": false, "error": e }),
    };
    let marker = format!("MOCH_PROBE_{}", std::process::id());
    let cmd = format!("echo {marker}\n");
    unsafe {
        libc::write(m, cmd.as_ptr() as *const libc::c_void, cmd.len());
    }
    let mut shell_ok = false;
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut buf = Vec::new();
    let mut tmp = [0u8; READ_SIZE];
    while Instant::now() < deadline {
        let mut pfd = libc::pollfd {
            fd: m,
            events: libc::POLLIN,
            revents: 0,
        };
        let prc = unsafe { libc::poll(&mut pfd, 1, 500) };
        if prc > 0 {
            let n = unsafe { libc::read(m, tmp.as_mut_ptr() as *mut libc::c_void, tmp.len()) };
            if n <= 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n as usize]);
            if String::from_utf8_lossy(&buf).contains(&marker) {
                shell_ok = true;
                break;
            }
        }
    }
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
        libc::kill(pid, libc::SIGKILL);
        let mut st: libc::c_int = 0;
        libc::waitpid(pid, &mut st, 0);
        libc::close(m);
    }
    json!({ "pty": true, "guest": true, "shell": shell_ok })
}

// Keep unused import clean when File isn't directly referenced
#[allow(dead_code)]
fn _unused_helper(_f: std::fs::File) {
    let _ = unsafe { std::fs::File::from_raw_fd(0) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_validation_matches_python() {
        assert_eq!(normalize_session_id("__default__"), Some("__default__".into()));
        assert_eq!(public_session_id("__default__"), None);
        assert_eq!(public_session_id("tab-1_a.b"), Some("tab-1_a.b".into()));
        assert_eq!(public_session_id(".."), None);
        assert_eq!(public_session_id("bad/id"), None);
    }
}
