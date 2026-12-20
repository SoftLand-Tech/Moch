use jni::objects::GlobalRef;
use jni::JavaVM;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug)]
pub struct RuntimeConfig {
    #[allow(dead_code)]
    pub files_dir: PathBuf,
    pub hermes_home: PathBuf,
    pub linux_dir: PathBuf,
    pub workspace_dir: PathBuf,
    pub scratch_dir: PathBuf,
    pub native_lib_dir: PathBuf,
    pub runtime_asset_tar: PathBuf,
    /// The APK's bundled guest image (moch-alpine-guest.tgz): proot + libs +
    /// an extracted Alpine rootfs. The "alpine" distro unpacks this offline —
    /// no download at all for that path.
    pub guest_bundle_tar: PathBuf,
    pub host_pid: u32,
    pub control_port: u16,
    pub control_token: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct GatewayState {
    pub started: bool,
    pub starting: bool,
    pub port: Option<u16>,
    pub token: Option<String>,
    pub error: Option<String>,
    /// A non-fatal environment repair problem (e.g. the browser's MCP client
    /// could not be installed). Reported to the UI without stopping the agent.
    pub warning: Option<String>,
    #[serde(skip_serializing)]
    pub boot_gave_up: bool,
    #[serde(skip_serializing)]
    pub hermes_version: Option<String>,
    #[serde(skip_serializing)]
    pub python_version: Option<String>,
}

pub static CONFIG: OnceLock<Mutex<Option<RuntimeConfig>>> = OnceLock::new();
pub static GATEWAY: OnceLock<Mutex<GatewayState>> = OnceLock::new();
pub static JAVA_VM: OnceLock<JavaVM> = OnceLock::new();
pub static HELPER_CLASS: OnceLock<GlobalRef> = OnceLock::new();

pub fn config_lock() -> &'static Mutex<Option<RuntimeConfig>> {
    CONFIG.get_or_init(|| Mutex::new(None))
}

pub fn gateway_lock() -> &'static Mutex<GatewayState> {
    GATEWAY.get_or_init(|| Mutex::new(GatewayState::default()))
}

pub fn get_config() -> Result<RuntimeConfig, String> {
    config_lock()
        .lock()
        .map_err(|_| "config lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "MochNative runtime not initialized".to_string())
}

pub fn set_config(cfg: RuntimeConfig) {
    if let Ok(mut guard) = config_lock().lock() {
        *guard = Some(cfg);
    }
}

pub fn generate_token_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut buf);
    } else {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for (i, b) in buf.iter_mut().enumerate() {
            *b = ((now >> ((i % 16) * 4)) as u8).wrapping_add(i as u8);
        }
    }
    let mut out = String::with_capacity(bytes * 2);
    for b in buf {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

pub fn jni_download_file(url: &str, dest_path: &str) -> Result<(), String> {
    let vm = JAVA_VM
        .get()
        .ok_or_else(|| "JavaVM not initialized".to_string())?;
    let cls_ref = HELPER_CLASS
        .get()
        .ok_or_else(|| "MochNative class ref not initialized".to_string())?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|e| format!("attach JNI thread: {e}"))?;
    let cls: &jni::objects::JClass = cls_ref.as_obj().into();
    let j_url = env
        .new_string(url)
        .map_err(|e| format!("jni new_string url: {e}"))?;
    let j_dest = env
        .new_string(dest_path)
        .map_err(|e| format!("jni new_string dest: {e}"))?;
    let res = env
        .call_static_method(
            cls,
            "downloadFile",
            "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
            &[(&j_url).into(), (&j_dest).into()],
        )
        .map_err(|e| {
            let _ = env.exception_clear();
            format!("call downloadFile: {e}")
        })?;
    let jstr = res
        .l()
        .map_err(|e| format!("downloadFile return object: {e}"))?;
    if jstr.is_null() {
        return Ok(());
    }
    let err_msg: String = env
        .get_string((&jstr).into())
        .map_err(|e| format!("read downloadFile error: {e}"))?
        .into();
    if err_msg.is_empty() {
        Ok(())
    } else {
        Err(err_msg)
    }
}

pub fn jni_theme_rpc(request: &str) -> Result<String, String> {
    let vm = JAVA_VM
        .get()
        .ok_or_else(|| "JavaVM not initialized".to_string())?;
    let cls_ref = HELPER_CLASS
        .get()
        .ok_or_else(|| "MochNative class ref not initialized".to_string())?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|e| format!("attach JNI thread: {e}"))?;
    let cls: &jni::objects::JClass = cls_ref.as_obj().into();
    let j_req = env
        .new_string(request)
        .map_err(|e| format!("jni new_string theme request: {e}"))?;
    let res = env
        .call_static_method(
            cls,
            "themeRpc",
            "(Ljava/lang/String;)Ljava/lang/String;",
            &[(&j_req).into()],
        )
        .map_err(|e| {
            let _ = env.exception_clear();
            format!("call themeRpc: {e}")
        })?;
    let jstr = res
        .l()
        .map_err(|e| format!("themeRpc return object: {e}"))?;
    if jstr.is_null() {
        return Err("themeRpc returned null".to_string());
    }
    let out: String = env
        .get_string((&jstr).into())
        .map_err(|e| format!("read themeRpc result: {e}"))?
        .into();
    Ok(out)
}

pub fn jni_post_cron_knock(title: &str, text: &str) -> Result<(), String> {
    let vm = JAVA_VM
        .get()
        .ok_or_else(|| "JavaVM not initialized".to_string())?;
    let cls_ref = HELPER_CLASS
        .get()
        .ok_or_else(|| "MochNative class ref not initialized".to_string())?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|e| format!("attach JNI thread: {e}"))?;
    let cls: &jni::objects::JClass = cls_ref.as_obj().into();
    let j_title = env
        .new_string(title)
        .map_err(|e| format!("jni new_string title: {e}"))?;
    let j_text = env
        .new_string(text)
        .map_err(|e| format!("jni new_string text: {e}"))?;
    env.call_static_method(
        cls,
        "postCronKnock",
        "(Ljava/lang/String;Ljava/lang/String;)V",
        &[(&j_title).into(), (&j_text).into()],
    )
    .map_err(|e| format!("call postCronKnock: {e}"))?;
    Ok(())
}
