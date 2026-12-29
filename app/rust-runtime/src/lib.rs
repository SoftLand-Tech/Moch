mod browser_mcp;
mod mobile_mcp;
mod mobile_runner;
mod mcp_hub;
mod mcp_server;
mod control_server;
mod hermes_sup;
mod linux_env;
mod moch_gateway;
mod opencode_sup;
mod state;
mod terminal;
mod theme_mcp;

use jni::objects::{JClass, JString};
use jni::sys::{jboolean, jint, jstring};
use jni::JNIEnv;
use serde_json::json;
use state::{generate_token_hex, set_config, RuntimeConfig, HELPER_CLASS, JAVA_VM};
use std::path::PathBuf;

fn jstr_to_string(env: &mut JNIEnv, s: JString) -> String {
    if s.is_null() {
        return String::new();
    }
    env.get_string(&s).map(|j| j.into()).unwrap_or_default()
}

fn jstr_opt(env: &mut JNIEnv, s: JString) -> Option<String> {
    if s.is_null() {
        return None;
    }
    let val: String = env.get_string(&s).map(|j| j.into()).unwrap_or_default();
    if val.trim().is_empty() {
        None
    } else {
        Some(val)
    }
}

fn to_jstring<'local>(env: &mut JNIEnv<'local>, s: &str) -> jstring {
    env.new_string(s)
        .expect("create java string")
        .into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeInit<'local>(
    mut env: JNIEnv<'local>,
    class: JClass<'local>,
    files_dir: JString<'local>,
    native_lib_dir: JString<'local>,
    runtime_asset_tar: JString<'local>,
    guest_bundle_tar: JString<'local>,
    host_pid: jint,
) -> jstring {
    if JAVA_VM.get().is_none() {
        if let Ok(vm) = env.get_java_vm() {
            let _ = JAVA_VM.set(vm);
        }
    }
    if HELPER_CLASS.get().is_none() {
        let cls_obj = env
            .find_class("com/hermes/pocket/hermes/MochNative")
            .unwrap_or(class);
        if let Ok(gref) = env.new_global_ref(cls_obj) {
            let _ = HELPER_CLASS.set(gref);
        }
    }

    let files = PathBuf::from(jstr_to_string(&mut env, files_dir));
    let native_lib = PathBuf::from(jstr_to_string(&mut env, native_lib_dir));
    let asset_tar = PathBuf::from(jstr_to_string(&mut env, runtime_asset_tar));
    let guest_bundle = PathBuf::from(jstr_to_string(&mut env, guest_bundle_tar));
    let hermes_home = files.join(".hermes");
    let log_dir = hermes_home.join("logs");
    let _ = std::fs::create_dir_all(&log_dir);
    let panic_log = log_dir.join("rust-panic.txt");
    std::panic::set_hook(Box::new(move |info| {
        let _ = std::fs::write(&panic_log, format!("{info}\n"));
    }));
    let linux_dir = hermes_home.join("linux");
    let workspace_dir = hermes_home.join("workspace");
    let scratch_dir = hermes_home.join("cache").join("scratch");

    let _ = std::fs::create_dir_all(&workspace_dir);
    let _ = std::fs::create_dir_all(&scratch_dir);

    let control_token = generate_token_hex(24);
    let control_port = match control_server::start_control_server(control_token.clone()) {
        Ok(p) => p,
        Err(e) => return to_jstring(&mut env, &json!({"ok": false, "error": e}).to_string()),
    };

    let gateway_home = hermes_home.clone();

    let cfg = RuntimeConfig {
        files_dir: files,
        hermes_home,
        linux_dir,
        workspace_dir,
        scratch_dir,
        native_lib_dir: native_lib,
        runtime_asset_tar: asset_tar,
        guest_bundle_tar: guest_bundle,
        host_pid: host_pid as u32,
        control_port,
        control_token,
    };
    set_config(cfg);
    if let Err(e) = moch_gateway::start(&gateway_home) {
        eprintln!("[moch-gateway] failed to start: {e}");
    }
    to_jstring(&mut env, &json!({"ok": true, "controlPort": control_port}).to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeStatusJson<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let s = hermes_sup::status_json();
    env.new_string(s).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeGatewayInfoJson<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let s = hermes_sup::gateway_info_json();
    env.new_string(s).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeStartHermesGateway<'local>(
    _env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jboolean {
    if hermes_sup::start_hermes_gateway_async() { 1 } else { 0 }
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativePrepareHermesRuntime<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let out = match hermes_sup::prepare_hermes_app_bundle() {
        Ok(()) => json!({"ok": true}),
        Err(e) => json!({"ok": false, "error": e}),
    };
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeEnsureHermesInstalled<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let out = match hermes_sup::ensure_hermes_guest_installed() {
        Ok(()) => {
            hermes_sup::start_hermes_gateway_async();
            json!({"ok": true})
        }
        Err(e) => json!({"ok": false, "error": e}),
    };
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeStopHermesGateway<'local>(
    _env: JNIEnv<'local>,
    _class: JClass<'local>,
) {
    hermes_sup::stop_hermes_gateway();
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeNotifyBrowserGate<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    active: jboolean,
    port: jint,
    token: JString<'local>,
) {
    let tok = jstr_to_string(&mut env, token);
    hermes_sup::notify_browser_gate(active != 0, port.max(0) as u16, &tok);
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxBootstrap<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    distro: JString<'local>,
) -> jstring {
    let d = jstr_to_string(&mut env, distro);
    let res = linux_env::bootstrap(&d);
    // Deliberately NO agent start here: bootstrap's callers own that timing.
    // Auto-starting the Hermes supervisor the moment the guest lands made its
    // venv setup (apt + pip install) race onboarding step 1's own package
    // installs on the dpkg lock and phone I/O — both crawled, and the
    // "Starting your agent" banner sat over the whole step. The thinker step
    // calls hermesEnsure() (venv + start) with its own progress UI; Settings
    // fires hermesEnsure() after its install; later launches start via
    // HermesRuntime. See onboarding/thinker.tsx + settings.tsx.
    to_jstring(&mut env, &res.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxExec<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    command: JString<'local>,
    timeout_sec: jint,
) -> jstring {
    let cmd = jstr_to_string(&mut env, command);
    let out = linux_env::exec_in_guest(&cmd, timeout_sec.max(1) as u64);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxStatus<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
    walk: jboolean,
) -> jstring {
    let out = linux_env::status(walk != 0);
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxReset<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    hermes_sup::stop_hermes_gateway();
    let out = linux_env::reset();
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermProbe<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let out = terminal::probe();
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermStart<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
    cols: jint,
    rows: jint,
) -> jstring {
    let out = terminal::start_session_internal(
        terminal::LEGACY_SESSION_ID,
        None,
        cols.max(1) as u16,
        rows.max(1) as u16,
        true,
    );
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermWrite<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    data_b64: JString<'local>,
) -> jstring {
    let b64 = jstr_to_string(&mut env, data_b64);
    let out = terminal::write_session_internal(terminal::LEGACY_SESSION_ID, &b64, true);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermDrain<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let out = terminal::drain_session_internal(terminal::LEGACY_SESSION_ID, true);
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermReplay<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let out = terminal::replay_session_internal(terminal::LEGACY_SESSION_ID, true);
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermResize<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
    cols: jint,
    rows: jint,
) -> jstring {
    let out = terminal::resize_session_internal(
        terminal::LEGACY_SESSION_ID,
        cols.max(1) as u16,
        rows.max(1) as u16,
        true,
    );
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermKill<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let out = terminal::kill_session_internal(terminal::LEGACY_SESSION_ID, true);
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermStartSession<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    cwd: JString<'local>,
    cols: jint,
    rows: jint,
) -> jstring {
    let sid = jstr_to_string(&mut env, session_id);
    let cwd_opt = jstr_opt(&mut env, cwd);
    let out = terminal::start_session_internal(
        &sid,
        cwd_opt.as_deref(),
        cols.max(1) as u16,
        rows.max(1) as u16,
        false,
    );
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermWriteSession<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    data_b64: JString<'local>,
) -> jstring {
    let sid = jstr_to_string(&mut env, session_id);
    let b64 = jstr_to_string(&mut env, data_b64);
    let out = terminal::write_session_internal(&sid, &b64, false);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermDrainSession<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
) -> jstring {
    let sid = jstr_to_string(&mut env, session_id);
    let out = terminal::drain_session_internal(&sid, false);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermReplaySession<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
) -> jstring {
    let sid = jstr_to_string(&mut env, session_id);
    let out = terminal::replay_session_internal(&sid, false);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermClearSession<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
) -> jstring {
    let sid = jstr_to_string(&mut env, session_id);
    let out = terminal::clear_session_internal(&sid, false);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermResizeSession<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    cols: jint,
    rows: jint,
) -> jstring {
    let sid = jstr_to_string(&mut env, session_id);
    let out = terminal::resize_session_internal(&sid, cols.max(1) as u16, rows.max(1) as u16, false);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeLinuxTermKillSession<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
) -> jstring {
    let sid = jstr_to_string(&mut env, session_id);
    let out = terminal::kill_session_internal(&sid, false);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeOpencodeEnsure<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    password: JString<'local>,
    launch: jboolean,
) -> jstring {
    let pw = jstr_to_string(&mut env, password);
    let out = opencode_sup::ensure_server(&pw, launch != 0);
    to_jstring(&mut env, &out.to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeOpencodeStop<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let out = opencode_sup::stop_server();
    env.new_string(out.to_string()).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeOpencodeStatus<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    password: JString<'local>,
) -> jstring {
    let pw = jstr_to_string(&mut env, password);
    let alive = !pw.trim().is_empty() && opencode_sup::guest_alive(&pw);
    to_jstring(&mut env, &json!({"alive": alive, "port": 4096}).to_string())
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeMobileModelStatusJson<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let s = mobile_runner::status_json();
    env.new_string(s).expect("java string").into_raw()
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeMobileModelStart<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    auto_install: jboolean,
) -> jstring {
    let s = mobile_runner::start_json(auto_install != 0);
    to_jstring(&mut env, &s)
}

#[no_mangle]
pub extern "system" fn Java_com_hermes_pocket_hermes_MochNative_nativeMobileModelStop<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let s = mobile_runner::stop_json();
    env.new_string(s).expect("java string").into_raw()
}
