use crate::hermes_sup;
use crate::opencode_sup;
use crate::state::{get_config, jni_download_file, RuntimeConfig};
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const PROOT_URL: &str =
    "https://packages.termux.dev/apt/termux-main/pool/main/p/proot/proot_5.1.107.105_aarch64.deb";
pub const LIBTALLOC_URL: &str =
    "https://packages.termux.dev/apt/termux-main/pool/main/libt/libtalloc/libtalloc_2.5.0_aarch64.deb";
pub const SHMEM_URL: &str =
    "https://packages.termux.dev/apt/termux-main/pool/main/liba/libandroid-shmem/libandroid-shmem_0.7_aarch64.deb";

pub const UBUNTU_URL: &str =
    "https://cdimage.ubuntu.com/ubuntu-base/releases/noble/release/ubuntu-base-24.04.4-base-arm64.tar.gz";
pub const DEBIAN_URL: &str =
    "https://github.com/debuerreotype/docker-debian-artifacts/raw/dist-arm64v8/bookworm/oci/blobs/rootfs.tar.gz";

pub const PROOT_SHA256: &str = "da329490a50b9708d3be17357013cb3cd1c20b84c1849b51d437cb19ea2b1439";
pub const LIBTALLOC_SHA256: &str = "556591f43bb773ad8777e1a29522640866a55f95dab71914418b94a8c58ad5a7";
pub const SHMEM_SHA256_REAL: &str = "0da3a24d558b93c92bcf8d611e0826a99ff96e396b148e6cdf33b47c47c57ff6";
pub const UBUNTU_SHA256: &str = "04207713ece899c3740823d33690441ad3a7f0ded1101aca744e2b0f37ac7ff2";
pub const DEBIAN_SHA256: &str = "5253071eb43403aa847239c81e354ab7f008a222e5f909eb323f9db555504a95";

pub const LINKER64: &str = "/system/bin/linker64";
pub const LOADER_LIB_NAME: &str = "libproot-loader.so";
pub const STAMP_NAME: &str = ".provision-stamp";
pub const STAMP_MECHANISM: u32 = 2;
pub const SHIM_FORMAT: u32 = 7;

/// The bundled Alpine distro id (onboarding's default tile). Its whole guest
/// tree ships inside the APK as moch-alpine-guest.tgz — bootstrap unpacks it
/// and downloads NOTHING for this path.
pub const ALPINE_DISTRO: &str = "alpine";
/// Stamp value for the bundled Alpine guest. Bump with the bundle (script +
/// ALPINE version) so a stale on-device tree re-provisions instead of riding
/// an existence check.
pub const ALPINE_BUNDLE_STAMP: &str = "bundled:alpine-3.22.8";
pub const ALPINE_ASSET_NAME: &str = "moch-alpine-guest.tgz";

pub const FAKE_UTSNAME: &str =
    "\\Linux\\localhost\\6.17.0-moch\\#1 SMP PREEMPT_DYNAMIC\\aarch64\\localdomain\\-1\\";

pub const GUEST_HOME: &str = "/root";
pub const GUEST_PATH_PREFIX: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const DNS_RESOLV: &str = "nameserver 8.8.8.8\nnameserver 1.1.1.1\n";

static SIZE_MB_CACHE: OnceLock<Mutex<Option<f64>>> = OnceLock::new();
const SIZE_CACHE_FILE: &str = ".rootfs-size-mb";

fn size_cache() -> &'static Mutex<Option<f64>> {
    SIZE_MB_CACHE.get_or_init(|| Mutex::new(None))
}

fn read_size_cache_file(linux_dir: &Path) -> Option<f64> {
    fs::read_to_string(linux_dir.join(SIZE_CACHE_FILE))
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
}

fn write_size_cache_file(linux_dir: &Path, mb: f64) {
    let _ = fs::write(linux_dir.join(SIZE_CACHE_FILE), format!("{mb:.1}\n"));
}

pub(crate) fn invalidate_size_cache(linux_dir: &Path) {
    if let Ok(mut c) = size_cache().lock() {
        *c = None;
    }
    let _ = fs::remove_file(linux_dir.join(SIZE_CACHE_FILE));
}

pub fn pinned_sha256(url: &str) -> Option<&'static str> {
    match url {
        PROOT_URL => Some(PROOT_SHA256),
        LIBTALLOC_URL => Some(LIBTALLOC_SHA256),
        SHMEM_URL => Some(SHMEM_SHA256_REAL),
        UBUNTU_URL => Some(UBUNTU_SHA256),
        DEBIAN_URL => Some(DEBIAN_SHA256),
        _ => None,
    }
}

pub fn rootfs_url_for_distro(distro: &str) -> Option<&'static str> {
    match distro {
        "ubuntu-24.04" => Some(UBUNTU_URL),
        "debian-12" => Some(DEBIAN_URL),
        _ => None,
    }
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{:02x}", b));
    }
    Ok(hex)
}

pub fn download_and_verify<F>(url: &str, dest: &Path, downloader: F) -> Result<(), String>
where
    F: FnOnce(&str, &str) -> Result<(), String>,
{
    let pin = pinned_sha256(url)
        .ok_or_else(|| format!("refusing to download {url}: no pinned sha256 (fail closed)"))?;
    let dest_str = dest
        .to_str()
        .ok_or_else(|| "non-UTF8 destination path".to_string())?;
    downloader(url, dest_str)?;
    let got = sha256_file(dest)?;
    if got != pin {
        let _ = fs::remove_file(dest);
        return Err(format!(
            "sha256 mismatch for {}: got {got}, pinned {pin}",
            url.rsplit('/').next().unwrap_or(url)
        ));
    }
    Ok(())
}

pub fn ar_extract_member(ar_path: &Path, member_name: &str, dest: &Path) -> Result<(), String> {
    let data = fs::read(ar_path).map_err(|e| format!("read ar {}: {e}", ar_path.display()))?;
    if data.len() < 8 || &data[..8] != b"!<arch>\n" {
        return Err(format!("not an ar archive: {}", ar_path.display()));
    }
    let mut off = 8usize;
    while off + 60 <= data.len() {
        let header = &data[off..off + 60];
        let raw_name = String::from_utf8_lossy(&header[0..16]);
        let name = raw_name.trim_end().trim_end_matches('/');
        let size_str = String::from_utf8_lossy(&header[48..58]);
        let size: usize = size_str
            .trim()
            .parse()
            .map_err(|e| format!("bad ar size '{size_str}': {e}"))?;
        let body_start = off + 60;
        let body_end = body_start + size;
        if body_end > data.len() {
            return Err("truncated ar member".to_string());
        }
        if name == member_name {
            fs::write(dest, &data[body_start..body_end])
                .map_err(|e| format!("write {}: {e}", dest.display()))?;
            return Ok(());
        }
        off = body_end + (size % 2);
    }
    Err(format!("member {member_name:?} not found in {}", ar_path.display()))
}

fn normalize_lexical(path: &Path) -> Result<PathBuf, String> {
    let mut stack: Vec<Component<'_>> = Vec::new();
    for c in path.components() {
        match c {
            Component::Prefix(p) => stack.push(Component::Prefix(p)),
            Component::RootDir => {
                stack.clear();
                stack.push(Component::RootDir);
            }
            Component::CurDir => {}
            Component::ParentDir => match stack.last() {
                Some(Component::Normal(_)) => {
                    stack.pop();
                }
                Some(Component::RootDir) | None => {
                    return Err("path escapes destination root".to_string());
                }
                _ => {
                    stack.push(Component::ParentDir);
                }
            },
            Component::Normal(s) => stack.push(Component::Normal(s)),
        }
    }
    Ok(stack.iter().collect())
}

/// Traversal predicate matching `linux_env.py::_check_member`:
/// - member path must be relative and normalize inside `dest`
/// - relative symlink/hardlink targets must normalize inside `dest`
/// - absolute symlink targets are allowed verbatim (guest paths under proot)
pub fn check_tar_member(
    dest: &Path,
    member_rel: &Path,
    is_symlink: bool,
    is_hardlink: bool,
    link_target: Option<&Path>,
) -> Result<PathBuf, String> {
    if member_rel.is_absolute() {
        return Err(format!("unsafe member path (absolute): {}", member_rel.display()));
    }
    let joined = dest.join(member_rel);
    let norm = normalize_lexical(&joined)?;
    let dest_norm = normalize_lexical(dest)?;
    if !norm.starts_with(&dest_norm) {
        return Err(format!("unsafe member path (escapes dest): {}", member_rel.display()));
    }
    if (is_symlink || is_hardlink) && link_target.is_some() {
        let target = link_target.unwrap();
        if target.is_absolute() {
            return Ok(norm);
        }
        let base = if is_symlink {
            norm.parent().unwrap_or(&dest_norm).to_path_buf()
        } else {
            dest_norm.clone()
        };
        let target_norm = normalize_lexical(&base.join(target))?;
        if !target_norm.starts_with(&dest_norm) {
            return Err(format!(
                "unsafe link target {} on member {}",
                target.display(),
                member_rel.display()
            ));
        }
    }
    Ok(norm)
}

pub fn safe_extract_tar_reader<R: Read>(reader: R, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| format!("mkdir {}: {e}", dest.display()))?;
    let mut archive = tar::Archive::new(reader);
    archive.set_preserve_permissions(true);
    archive.set_preserve_mtime(false);
    archive.set_unpack_xattrs(false);

    let entries = archive
        .entries()
        .map_err(|e| format!("read tar entries: {e}"))?;

    let mut deferred_hardlinks: Vec<(PathBuf, PathBuf)> = Vec::new();
    let dest_norm = normalize_lexical(dest)?;

    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| format!("tar entry: {e}"))?;
        let path = entry
            .path()
            .map_err(|e| format!("tar entry path: {e}"))?
            .into_owned();
        let entry_type = entry.header().entry_type();
        let is_sym = entry_type.is_symlink();
        let is_hard = entry_type.is_hard_link();
        let link_name = entry
            .link_name()
            .map_err(|e| format!("tar link name: {e}"))?
            .map(|p| p.into_owned());

        let target_path = check_tar_member(&dest_norm, &path, is_sym, is_hard, link_name.as_deref())?;

        if entry_type.is_dir() {
            if fs::symlink_metadata(&target_path)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                continue;
            }
            fs::create_dir_all(&target_path)
                .map_err(|e| format!("mkdir {}: {e}", target_path.display()))?;
            continue;
        }
        if let Some(parent) = target_path.parent() {
            if !fs::symlink_metadata(parent)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("mkdir parent {}: {e}", parent.display()))?;
            }
        }
        if is_sym {
            if let Some(link) = link_name {
                let _ = fs::remove_file(&target_path);
                std::os::unix::fs::symlink(&link, &target_path).map_err(|e| {
                    format!(
                        "symlink {} -> {}: {e}",
                        target_path.display(),
                        link.display()
                    )
                })?;
            }
            continue;
        }
        if is_hard {
            if let Some(link) = link_name {
                let src = dest_norm.join(link);
                deferred_hardlinks.push((src, target_path));
            }
            continue;
        }
        if entry_type.is_file() {
            let _ = fs::remove_file(&target_path);
            let mut out = File::create(&target_path)
                .map_err(|e| format!("create {}: {e}", target_path.display()))?;
            std::io::copy(&mut entry, &mut out)
                .map_err(|e| format!("extract {}: {e}", target_path.display()))?;
            if let Ok(mode) = entry.header().mode() {
                let _ = fs::set_permissions(
                    &target_path,
                    fs::Permissions::from_mode((mode & 0o777) | 0o200),
                );
            }
        }
    }

    for (src, dst) in deferred_hardlinks {
        let _ = fs::remove_file(&dst);
        if fs::hard_link(&src, &dst).is_err() && src.exists() {
            let _ = fs::copy(&src, &dst);
        }
    }
    Ok(())
}

pub fn extract_tar_auto(tarball: &Path, dest: &Path) -> Result<(), String> {
    let mut f = File::open(tarball).map_err(|e| format!("open {}: {e}", tarball.display()))?;
    let mut magic = [0u8; 6];
    let n = f.read(&mut magic).unwrap_or(0);
    drop(f);

    let file = File::open(tarball).map_err(|e| format!("reopen {}: {e}", tarball.display()))?;
    let buf = BufReader::new(file);
    if n >= 2 && magic[0] == 0x1f && magic[1] == 0x8b {
        safe_extract_tar_reader(GzDecoder::new(buf), dest)
    } else if n >= 6 && &magic[..6] == b"\xfd7zXZ\x00" {
        let mut decompressed = Vec::new();
        let mut reader = buf;
        lzma_rs::xz_decompress(&mut reader, &mut decompressed)
            .map_err(|e| format!("xz decompress {}: {e}", tarball.display()))?;
        safe_extract_tar_reader(&decompressed[..], dest)
    } else {
        safe_extract_tar_reader(buf, dest)
    }
}

fn deb_extract_file(deb: &Path, td: &Path, path_suffix: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(td).map_err(|e| format!("mkdir {}: {e}", td.display()))?;
    let data_tar = td.join("data.tar.xz");
    ar_extract_member(deb, "data.tar.xz", &data_tar)?;
    let root = td.join("deb");
    extract_tar_auto(&data_tar, &root)?;

    fn find_suffix(dir: &Path, suffix: &str, hits: &mut Vec<PathBuf>) {
        if let Ok(rd) = fs::read_dir(dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if p.is_dir() {
                    find_suffix(&p, suffix, hits);
                } else if p.is_file() {
                    if let Some(s) = p.to_str() {
                        if s.ends_with(suffix) {
                            hits.push(p);
                        }
                    }
                }
            }
        }
    }
    let mut hits = Vec::new();
    find_suffix(&root, path_suffix, &mut hits);
    hits.sort();
    hits.into_iter()
        .next()
        .ok_or_else(|| format!("{path_suffix:?} not found in {}", deb.display()))
}

pub fn ensure_guest_dns(linux_dir: &Path) {
    let resolv = linux_dir.join("rootfs").join("etc").join("resolv.conf");
    if let Ok(meta) = fs::metadata(&resolv) {
        if meta.len() > 0 {
            return;
        }
    }
    if let Some(parent) = resolv.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&resolv, DNS_RESOLV);
}

pub fn ensure_guest_sh_is_bash(linux_dir: &Path) {
    let guest_sh = linux_dir.join("rootfs").join("bin").join("sh");
    let guest_bash = linux_dir.join("rootfs").join("usr").join("bin").join("bash");
    if guest_bash.exists() {
        if let Ok(target) = fs::read_link(&guest_sh) {
            if target.to_string_lossy().contains("dash") {
                let _ = fs::remove_file(&guest_sh);
                let _ = std::os::unix::fs::symlink("/usr/bin/bash", &guest_sh);
            }
        }
    }
}

/// The guest's interactive shell: /bin/bash on Ubuntu/Debian, /bin/sh
/// (busybox ash) on Alpine — a stock Alpine minirootfs ships no bash. The
/// shim and the PTY terminal both go through this; NOTHING may hardcode
/// /bin/bash (an Alpine terminal would die at execve).
pub fn guest_shell_path(rootfs: &Path) -> &'static str {
    if rootfs.join("bin").join("bash").exists() || rootfs.join("usr/bin/bash").exists() {
        "/bin/bash"
    } else {
        "/bin/sh"
    }
}

#[derive(Default, Deserialize, Serialize)]
struct ProvisionStamp {
    mechanism: Option<u32>,
    proot: Option<String>,
    libtalloc: Option<String>,
    shmem: Option<String>,
    rootfs: Option<String>,
}

/// What to do with an existing rootfs on the bundled path.
#[derive(Debug, PartialEq, Eq)]
enum RootfsAction {
    /// Leave the tree alone: it matches the bundle and is complete.
    Keep,
    /// The tree is current but proot or a shim library vanished: copy just
    /// those files back from the bundle. Packages stay installed.
    RepairInPlace,
    /// Different or unknown tree, or a rootfs that cannot be repaired:
    /// replace it wholesale.
    Rebuild,
}

fn bundled_rootfs_action(
    stamp_rootfs: Option<&str>,
    expected: &str,
    rootfs_ok: bool,
    proot_ok: bool,
    libs_ok: bool,
) -> RootfsAction {
    if stamp_rootfs != Some(expected) {
        // Different distro (a switch) or no stamp at all — not salvageable.
        return RootfsAction::Rebuild;
    }
    // A half-deleted tree (an interrupted reset can leave bin/proot and the
    // shims while rootfs/etc is gone) must be REPLACED, never overlaid: the
    // bundle would unpack on top of stale files, and a venv that kept
    // bin/python3 plus its marker still passes the installed check. This must
    // come before the completeness check — both Keep and RepairInPlace assume
    // a live tree.
    if !rootfs_ok {
        return RootfsAction::Rebuild;
    }
    if proot_ok && libs_ok {
        return RootfsAction::Keep;
    }
    // Matching stamp and a real tree: only the launcher/shim files are gone,
    // so restore them without touching what the user installed.
    RootfsAction::RepairInPlace
}

/// What bootstrap() will do to the tree on disk. ONE decision function, so
/// status()'s `reinstall_replaces` warning can never disagree with the action
/// an actual reinstall takes.
fn rootfs_action(
    bundled: bool,
    stamp_rootfs: Option<&str>,
    expected: &str,
    rootfs_ok: bool,
    proot_ok: bool,
    libs_ok: bool,
) -> RootfsAction {
    if bundled {
        return bundled_rootfs_action(stamp_rootfs, expected, rootfs_ok, proot_ok, libs_ok);
    }
    // A download guest keeps a stamp-less tree (the Python mirror's rule);
    // only a *different* stamp or a missing tree is rebuilt.
    if !rootfs_ok || (stamp_rootfs.is_some() && stamp_rootfs != Some(expected)) {
        RootfsAction::Rebuild
    } else {
        RootfsAction::Keep
    }
}

fn read_stamp(linux_dir: &Path) -> ProvisionStamp {
    let path = linux_dir.join(STAMP_NAME);
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_stamp(linux_dir: &Path, rootfs_url: &str) -> Result<(), String> {
    let stamp = ProvisionStamp {
        mechanism: Some(STAMP_MECHANISM),
        proot: Some(PROOT_URL.to_string()),
        libtalloc: Some(LIBTALLOC_URL.to_string()),
        shmem: Some(SHMEM_URL.to_string()),
        rootfs: Some(rootfs_url.to_string()),
    };
    let text = serde_json::to_string_pretty(&stamp).map_err(|e| e.to_string())? + "\n";
    fs::write(linux_dir.join(STAMP_NAME), text).map_err(|e| format!("write stamp: {e}"))
}

fn rootfs_size_mb(rootfs: &Path) -> f64 {
    fn walk(dir: &Path, total: &mut u64) {
        if let Ok(rd) = fs::read_dir(dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if let Ok(meta) = fs::symlink_metadata(&p) {
                    if meta.is_dir() {
                        walk(&p, total);
                    } else if meta.is_file() {
                        *total = total.saturating_add(meta.len());
                    }
                }
            }
        }
    }
    if !rootfs.exists() {
        return 0.0;
    }
    let mut total = 0u64;
    walk(rootfs, &mut total);
    ((total as f64 / 1_000_000.0) * 10.0).round() / 10.0
}

fn shim_body(linux_dir: &Path) -> String {
    let shell = guest_shell_path(&linux_dir.join("rootfs"));
    format!(
        "#!/system/bin/sh\n# moch-shim-format: {SHIM_FORMAT}\n\
         : \"${{MOCH_NATIVE_LIB_DIR:?moch linux: MOCH_NATIVE_LIB_DIR unset}}\"\n\
         LD=\"{ld}\"\n\
         export LD_LIBRARY_PATH=\"$LD/bin/lib\"\n\
         export PROOT_LOADER=\"$MOCH_NATIVE_LIB_DIR/{LOADER_LIB_NAME}\"\n\
         export PROOT_TMP_DIR=\"$LD/tmp\"\n\
         mkdir -p \"$LD/tmp\"\n\
         [ -s \"$LD/rootfs/etc/resolv.conf\" ] || printf 'nameserver 8.8.8.8\\nnameserver 1.1.1.1\\n' > \"$LD/rootfs/etc/resolv.conf\"\n\
         WS=\"${{MOCH_WORKSPACE:-$LD/../workspace}}\"\n\
         SC=\"${{TMPDIR:-$LD/../cache/scratch}}\"\n\
         export HOME={GUEST_HOME}\n\
         export PATH=\"{GUEST_PATH_PREFIX}:$PATH\"\n\
         exec {LINKER64} \"$LD/bin/proot\" -r \"$LD/rootfs\" \\\n\
           -b \"$WS:/workspace\" -b \"$WS:$WS\" -b \"$SC:$SC\" -b /dev -b /proc -0 \\\n\
           --link2symlink --sysvipc -L --kernel-release='{FAKE_UTSNAME}' \\\n\
           -w /workspace {shell} \"$@\"\n",
        ld = linux_dir.display()
    )
}

pub fn ensure_shims(cfg: &RuntimeConfig) -> Result<(), String> {
    let bin_dir = cfg.linux_dir.join("bin");
    fs::create_dir_all(&bin_dir).map_err(|e| format!("mkdir bin: {e}"))?;
    let _ = fs::create_dir_all(cfg.linux_dir.join("tmp"));
    let body = shim_body(&cfg.linux_dir);
    for name in ["sh", "bash"] {
        let p = bin_dir.join(name);
        fs::write(&p, &body).map_err(|e| format!("write shim {name}: {e}"))?;
        let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o755));
    }
    ensure_guest_sh_is_bash(&cfg.linux_dir);
    Ok(())
}

/// A downloaded (Ubuntu/Debian) rootfs is complete only when its `dpkg`
/// is on disk as well as `etc/os-release`. The os-release-only probe passes
/// a tree whose extraction was interrupted after os-release landed — every
/// later bootstrap then "keeps" the half-tree and the guest fails downstream
/// forever. Both bases ship `usr/bin/dpkg`; `bin/dpkg` covers a non-merged
/// layout. (The bundled Alpine path decides by stamp instead — see
/// `bundled_rootfs_action`.)
fn download_rootfs_complete(rootfs: &Path) -> bool {
    if !rootfs.join("etc").join("os-release").exists() {
        return false;
    }
    rootfs.join("usr/bin/dpkg").exists() || rootfs.join("bin/dpkg").exists()
}

/// Copy proot + libtalloc + libandroid-shmem out of the bundled Alpine guest
/// asset. The bundle layout IS the launcher layout (bin/proot, bin/lib/*) —
/// the same files the bundled-RepairInPlace path restores. Fails if the
/// bundle is unreadable or lacks any of the three; callers fall back to the
/// pinned Termux downloads.
fn provision_launcher_from_bundle(
    cfg: &RuntimeConfig,
    tmp_base: &Path,
) -> Result<(), String> {
    let staging = tmp_base.join("launcher_bundle");
    extract_tar_auto(&cfg.guest_bundle_tar, &staging)?;
    for rel in ["bin/proot", "bin/lib/libtalloc.so.2", "bin/lib/libandroid-shmem.so"] {
        let src = staging.join(rel);
        if !src.exists() {
            return Err(format!("{ALPINE_ASSET_NAME} carried no {rel}"));
        }
        let dst = cfg.linux_dir.join(rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        fs::copy(&src, &dst).map_err(|e| format!("copy {rel}: {e}"))?;
    }
    let _ = fs::set_permissions(
        cfg.linux_dir.join("bin/proot"),
        fs::Permissions::from_mode(0o755),
    );
    Ok(())
}

pub fn bootstrap(distro: &str) -> serde_json::Value {
    if distro == "skip" {
        return json!({
            "ok": true,
            "skipped": true,
            "steps": ["Skipped — no Linux guest installed"]
        });
    }
    // "alpine" never downloads: its whole guest tree ships in the APK
    // (moch-alpine-guest.tgz). Ubuntu/Debian keep the pinned-download flow.
    let bundled = distro == ALPINE_DISTRO;
    let rootfs_id: String = if bundled {
        ALPINE_BUNDLE_STAMP.to_string()
    } else {
        match rootfs_url_for_distro(distro) {
            Some(u) => u.to_string(),
            None => {
                return json!({
                    "ok": false,
                    "error": format!("unsupported distro: {distro}"),
                    "steps": []
                });
            }
        }
    };
    if std::env::consts::ARCH != "aarch64" {
        return json!({
            "ok": false,
            "error": format!("Moch Linux requires an arm64 device (got {})", std::env::consts::ARCH),
            "steps": []
        });
    }
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": e, "steps": [] }),
    };

    let loader = cfg.native_lib_dir.join(LOADER_LIB_NAME);
    if !loader.exists() {
        return json!({
            "ok": false,
            "error": format!("app built without {LOADER_LIB_NAME} at {}", loader.display()),
            "steps": []
        });
    }

    let bin_dir = cfg.linux_dir.join("bin");
    let lib_dir = bin_dir.join("lib");
    let rootfs = cfg.linux_dir.join("rootfs");
    if let Err(e) = fs::create_dir_all(&lib_dir) {
        return json!({ "ok": false, "error": format!("mkdir {}: {e}", lib_dir.display()), "steps": [] });
    }
    let _ = fs::create_dir_all(&cfg.workspace_dir);
    let _ = fs::create_dir_all(&cfg.scratch_dir);
    let _ = fs::create_dir_all(cfg.linux_dir.join("tmp"));

    let stamp = read_stamp(&cfg.linux_dir);
    let mut steps: Vec<String> = Vec::new();
    let dl = |u: &str, d: &str| jni_download_file(u, d);

    let tmp_base = cfg.linux_dir.join("bootstrap_tmp");
    let _ = fs::remove_dir_all(&tmp_base);
    let _ = fs::create_dir_all(&tmp_base);

    let proot_bin = bin_dir.join("proot");
    if bundled {
        // The bundle carries proot + libs; nothing is downloaded for Alpine.
        steps.push("proot: bundled".to_string());
    } else {
        // 0. Launcher from the bundled Alpine asset when present: the bundle
        // already ships proot + both libs, so Ubuntu/Debian bootstrap needs
        // no Termux-pool downloads — whose pinned .deb URLs 404 whenever
        // Termux rotates builds (the 5.1.107.104 outage forced a pin bump).
        // The pinned downloads below remain the fallback for a bundle-less
        // build.
        let need_proot = !proot_bin.exists() || stamp.proot.as_deref() != Some(PROOT_URL);
        let need_talloc = !lib_dir.join("libtalloc.so.2").exists()
            || stamp.libtalloc.as_deref() != Some(LIBTALLOC_URL);
        let need_shmem = !lib_dir.join("libandroid-shmem.so").exists()
            || stamp.shmem.as_deref() != Some(SHMEM_URL);
        let mut launcher_bundled = false;
        if (need_proot || need_talloc || need_shmem) && cfg.guest_bundle_tar.exists() {
            match provision_launcher_from_bundle(&cfg, &tmp_base) {
                Ok(()) => {
                    launcher_bundled = true;
                    steps.push("launcher: bundled (offline)".to_string());
                }
                Err(e) => {
                    steps.push(format!("launcher bundle: FAILED {e} — downloading instead"));
                }
            }
        }

        // 1. proot
        if !launcher_bundled
            && (!proot_bin.exists() || stamp.proot.as_deref() != Some(PROOT_URL))
        {
            let deb = tmp_base.join("proot.deb");
            let work = tmp_base.join("proot_work");
            let res = download_and_verify(PROOT_URL, &deb, dl)
                .and_then(|_| deb_extract_file(&deb, &work, "usr/bin/proot"))
                .and_then(|src| {
                    fs::copy(&src, &proot_bin).map_err(|e| format!("copy proot: {e}"))?;
                    fs::set_permissions(&proot_bin, fs::Permissions::from_mode(0o755))
                        .map_err(|e| format!("chmod proot: {e}"))
                });
            if let Err(e) = res {
                steps.push(format!("proot: FAILED {e}"));
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
            steps.push("proot: ok".to_string());
        }
        let _ = fs::set_permissions(&proot_bin, fs::Permissions::from_mode(0o755));

        // 2. libtalloc
        let talloc_dst = lib_dir.join("libtalloc.so.2");
        if !launcher_bundled
            && (!talloc_dst.exists() || stamp.libtalloc.as_deref() != Some(LIBTALLOC_URL))
        {
            let deb = tmp_base.join("libtalloc.deb");
            let work = tmp_base.join("talloc_work");
            let res = download_and_verify(LIBTALLOC_URL, &deb, dl)
                .and_then(|_| deb_extract_file(&deb, &work, "libtalloc.so.2"))
                .and_then(|src| {
                    fs::copy(&src, &talloc_dst).map_err(|e| format!("copy libtalloc: {e}"))?;
                    Ok(())
                });
            if let Err(e) = res {
                steps.push(format!("libtalloc: FAILED {e}"));
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
            steps.push("libtalloc: ok".to_string());
        }

        // 3. libandroid-shmem
        let shmem_dst = lib_dir.join("libandroid-shmem.so");
        if !launcher_bundled
            && (!shmem_dst.exists() || stamp.shmem.as_deref() != Some(SHMEM_URL))
        {
            let deb = tmp_base.join("shmem.deb");
            let work = tmp_base.join("shmem_work");
            let res = download_and_verify(SHMEM_URL, &deb, dl)
                .and_then(|_| deb_extract_file(&deb, &work, "libandroid-shmem.so"))
                .and_then(|src| {
                    fs::copy(&src, &shmem_dst).map_err(|e| format!("copy shmem: {e}"))?;
                    Ok(())
                });
            if let Err(e) = res {
                steps.push(format!("libandroid-shmem: FAILED {e}"));
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
            steps.push("libandroid-shmem: ok".to_string());
        }
    }

    // 4. rootfs — BEFORE the shims, so ensure_shims sees the extracted tree
    // and picks the right guest shell (bash on Ubuntu/Debian, /bin/sh on
    // Alpine; a stock minirootfs has no bash).
    // A tree that never got its stamp (a partially extracted Alpine bundle,
    // or a leftover download whose stamp write died) would pass the
    // os-release probe below and only fail later at the completeness check
    // with "reinstall from Settings". For the bundled path decide on the
    // stamp instead: the bundle is local and cheap, so re-extract rather
    // than leave a mis-sized tree. The decision itself lives in rootfs_action
    // so status()'s reinstall warning cannot drift from it.
    let rootfs_ok = if bundled {
        rootfs.join("etc").join("os-release").exists()
    } else {
        download_rootfs_complete(&rootfs)
    };
    let proot_ok = proot_bin.exists();
    let libs_ok =
        lib_dir.join("libtalloc.so.2").exists() && lib_dir.join("libandroid-shmem.so").exists();
    // The bundled guest is complete only when proot AND both shim libs are
    // present — os-release alone is not a guest (BUG-123's lesson). An
    // interrupted reset can leave exactly this state with a matching stamp;
    // status() then reports "not installed" and Settings offers Install, so
    // repair from the local bundle instead of dead-ending on "reinstall from
    // Settings" (which hits this same check).
    let action = rootfs_action(
        bundled,
        stamp.rootfs.as_deref(),
        rootfs_id.as_str(),
        rootfs_ok,
        proot_ok,
        libs_ok,
    );
    // The bundled image is local: prove it is there BEFORE anything is deleted,
    // otherwise a build that shipped without it turns "switch to Alpine" into
    // "no guest at all" (the old rootfs was already removed by then).
    if bundled && !cfg.guest_bundle_tar.exists() {
        let e = format!(
            "bundled Alpine image missing ({ALPINE_ASSET_NAME}) — this build was made without scripts/package-alpine-guest.sh output"
        );
        steps.push(format!("alpine bundle: FAILED {e}"));
        let _ = fs::remove_dir_all(&tmp_base);
        return json!({ "ok": false, "error": e, "steps": steps });
    }
    // Repair in place: the guest tree is intact and current, only proot or a
    // shim library vanished (an interrupted reset can leave this). Re-extract
    // just those files from the bundle — deleting the rootfs here would throw
    // away every package the user installed, which the Settings dialog does
    // not promise.
    if bundled && rootfs.exists() && action == RootfsAction::RepairInPlace
    {
        let staging = tmp_base.join("alpine_bundle");
        let res = extract_tar_auto(&cfg.guest_bundle_tar, &staging).and_then(|_| {
            for rel in ["bin/proot", "bin/lib/libtalloc.so.2", "bin/lib/libandroid-shmem.so"] {
                let src = staging.join(rel);
                if !src.exists() {
                    continue;
                }
                let dst = cfg.linux_dir.join(rel);
                if let Some(parent) = dst.parent() {
                    fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
                }
                fs::copy(&src, &dst).map_err(|e| format!("copy {rel}: {e}"))?;
            }
            Ok(())
        });
        if let Err(e) = res {
            steps.push(format!("alpine bundle: FAILED {e}"));
            let _ = fs::remove_dir_all(&tmp_base);
            return json!({ "ok": false, "error": e, "steps": steps });
        }
        if proot_bin.exists() {
            let _ = fs::set_permissions(&proot_bin, fs::Permissions::from_mode(0o755));
        }
        if !proot_bin.exists() || !lib_dir.join("libtalloc.so.2").exists() || !lib_dir.join("libandroid-shmem.so").exists() {
            let e = format!("{ALPINE_ASSET_NAME} could not repair bin/proot or the shim libraries");
            steps.push(format!("alpine bundle: FAILED {e}"));
            let _ = fs::remove_dir_all(&tmp_base);
            return json!({ "ok": false, "error": e, "steps": steps });
        }
        steps.push("alpine bundle: repaired in place (offline)".to_string());
    }
    if bundled {
        if rootfs.exists() && action == RootfsAction::Rebuild
        {
            // Processes may still be running inside the old tree (a distro
            // switch): stop the guest services and let the Hermes supervisor exit
            // before its rootfs disappears. Otherwise the old gateway keeps
            // serving a deleted tree, and the supervisor respawns into a venv
            // that no longer exists and gives up — leaving the gateway down until
            // the app restarts.
            if !hermes_sup::stop_gateway_and_wait(Duration::from_secs(15)) {
                let e = "the old Linux guest is still shutting down — try again in a moment".to_string();
                steps.push(format!("rootfs: FAILED {e}"));
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
            let _ = opencode_sup::stop_server();
            if let Err(e) = fs::remove_dir_all(&rootfs) {
                // Fail closed: a half-removed tree can still have etc/os-release,
                // and proceeding would write the new stamp over stale files.
                let e = format!("removing the old Linux guest: {e}");
                steps.push(format!("rootfs: FAILED {e}"));
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
        }
        if !rootfs.join("etc").join("os-release").exists() {
            let bundle = &cfg.guest_bundle_tar;
            let res = if !bundle.exists() {
                Err(format!(
                    "bundled Alpine image missing ({ALPINE_ASSET_NAME}) — this build was made without scripts/package-alpine-guest.sh output"
                ))
            } else {
                // The bundle layout IS the guest tree layout (bin/proot,
                // bin/lib/*, rootfs/*) — one extraction installs everything.
                extract_tar_auto(bundle, &cfg.linux_dir)
            };
            if let Err(e) = res {
                steps.push(format!("alpine bundle: FAILED {e}"));
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
            if !proot_bin.exists() {
                let e = format!("{ALPINE_ASSET_NAME} carried no bin/proot");
                steps.push(format!("alpine bundle: FAILED {e}"));
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
            let _ = fs::set_permissions(&proot_bin, fs::Permissions::from_mode(0o755));
            steps.push("alpine bundle: ok (offline)".to_string());
            steps.push("rootfs: ok".to_string());
        }
    } else if action == RootfsAction::Rebuild {
        // Download + extract into a staging tree FIRST, swap only once the
        // new rootfs is complete on disk. The old order (delete the old
        // rootfs, then download) turned any network failure during a distro
        // switch into "no guest at all", and an interrupted extraction left
        // a poisoned partial tree that later bootstraps mistook for complete.
        let staging = cfg.linux_dir.join("rootfs_staging");
        let _ = fs::remove_dir_all(&staging);
        let fname = rootfs_id.rsplit('/').next().unwrap_or("rootfs.tar.gz");
        let tarball = tmp_base.join(fname);
        let res = download_and_verify(&rootfs_id, &tarball, dl)
            .and_then(|_| extract_tar_auto(&tarball, &staging))
            .and_then(|_| {
                if download_rootfs_complete(&staging) {
                    Ok(())
                } else {
                    Err("extracted rootfs is incomplete (missing etc/os-release or dpkg)".to_string())
                }
            });
        if let Err(e) = res {
            let _ = fs::remove_dir_all(&staging);
            steps.push(format!("rootfs: FAILED {e}"));
            let _ = fs::remove_dir_all(&tmp_base);
            return json!({ "ok": false, "error": e, "steps": steps });
        }
        steps.push("rootfs: ok".to_string());
        // Swap: stop any services running in the old tree, remove it, rename
        // the staged tree into place (same filesystem — atomic rename).
        if rootfs.exists() {
            if !hermes_sup::stop_gateway_and_wait(Duration::from_secs(15)) {
                let e = "the old Linux guest is still shutting down — try again in a moment".to_string();
                steps.push(format!("rootfs: FAILED {e}"));
                let _ = fs::remove_dir_all(&staging);
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
            let _ = opencode_sup::stop_server();
            if let Err(e) = fs::remove_dir_all(&rootfs) {
                let e = format!("removing the old Linux guest: {e}");
                steps.push(format!("rootfs: FAILED {e}"));
                let _ = fs::remove_dir_all(&staging);
                let _ = fs::remove_dir_all(&tmp_base);
                return json!({ "ok": false, "error": e, "steps": steps });
            }
        }
        if let Err(e) = fs::rename(&staging, &rootfs) {
            let e = format!("installing the staged rootfs: {e}");
            steps.push(format!("rootfs: FAILED {e}"));
            let _ = fs::remove_dir_all(&staging);
            let _ = fs::remove_dir_all(&tmp_base);
            return json!({ "ok": false, "error": e, "steps": steps });
        }
    }
    let _ = fs::remove_dir_all(&tmp_base);

    // 5. shims
    if let Err(e) = ensure_shims(&cfg) {
        steps.push(format!("shims: FAILED {e}"));
        let _ = fs::remove_dir_all(&tmp_base);
        return json!({ "ok": false, "error": e, "steps": steps });
    }
    steps.push("shims: ok".to_string());

    ensure_guest_sh_is_bash(&cfg.linux_dir);
    ensure_guest_dns(&cfg.linux_dir);
    steps.push("dns: ok".to_string());

    if let Err(e) = write_stamp(&cfg.linux_dir, &rootfs_id) {
        steps.push(format!("stamp: FAILED {e}"));
        return json!({ "ok": false, "error": e, "steps": steps });
    }
    steps.push("stamp: ok".to_string());

    let mb = rootfs_size_mb(&rootfs);
    if let Ok(mut c) = size_cache().lock() {
        *c = Some(mb);
    }
    write_size_cache_file(&cfg.linux_dir, mb);

    json!({
        "ok": true,
        "steps": steps
    })
}

pub fn resolve_guest_cwd(cwd: Option<&str>, workspace: &Path) -> (String, Option<String>) {
    let Some(raw) = cwd.map(str::trim).filter(|s| !s.is_empty()) else {
        return ("/workspace".to_string(), None);
    };
    let ws = normalize_lexical(workspace).unwrap_or_else(|_| workspace.to_path_buf());

    if raw == "/workspace" || raw.starts_with("/workspace/") {
        let sub = raw.trim_start_matches("/workspace").trim_start_matches('/');
        if sub.is_empty() {
            return ("/workspace".to_string(), None);
        }
        let rel = normalize_lexical(Path::new(sub));
        if let Ok(rel_p) = rel {
            let rel_s = rel_p.to_string_lossy().to_string();
            if rel_s.is_empty() || rel_s == "." || rel_s == ".." || rel_s.starts_with("../") {
                return ("/workspace".to_string(), None);
            }
            let host = ws.join(&rel_p);
            if host.is_dir() {
                return (format!("/workspace/{rel_s}"), None);
            }
        }
        return ("/workspace".to_string(), None);
    }

    let host_path = PathBuf::from(raw);
    if let Ok(host_norm) = normalize_lexical(&host_path) {
        if host_norm == ws {
            return ("/workspace".to_string(), None);
        }
        if let Ok(rel) = host_norm.strip_prefix(&ws) {
            let rel_s = rel.to_string_lossy().replace('\\', "/");
            if !rel_s.is_empty() && host_norm.is_dir() {
                return (format!("/workspace/{rel_s}"), None);
            }
            return ("/workspace".to_string(), None);
        }
        if host_norm == Path::new("/") {
            return ("/workspace".to_string(), None);
        }
        if host_norm.is_dir() {
            let s = host_norm.to_string_lossy().to_string();
            return (s.clone(), Some(s));
        }
    }
    ("/workspace".to_string(), None)
}

pub fn build_guest_launch(
    cfg: &RuntimeConfig,
    guest_argv: &[&str],
    cwd: Option<&str>,
    extra_env: Option<&HashMap<String, String>>,
) -> Result<(Vec<String>, HashMap<String, String>), String> {
    let proot = cfg.linux_dir.join("bin").join("proot");
    let rootfs = cfg.linux_dir.join("rootfs");
    if !proot.exists() || !rootfs.join("etc").join("os-release").exists() {
        return Err("guest not bootstrapped".to_string());
    }
    let _ = fs::create_dir_all(cfg.linux_dir.join("tmp"));
    let _ = fs::create_dir_all(&cfg.workspace_dir);
    let _ = fs::create_dir_all(&cfg.scratch_dir);

    let (workdir, mut extra_bind) = resolve_guest_cwd(cwd, &cfg.workspace_dir);
    let ws_str = cfg.workspace_dir.to_string_lossy().to_string();
    let sc_str = cfg.scratch_dir.to_string_lossy().to_string();
    let hh_str = cfg.hermes_home.to_string_lossy().to_string();

    if let Some(ref eb) = extra_bind {
        if eb == &ws_str || eb == &sc_str || eb == &hh_str {
            extra_bind = None;
        }
    }

    let mut env: HashMap<String, String> = std::env::vars().collect();
    env.remove("LD_PRELOAD");
    env.insert(
        "LD_LIBRARY_PATH".to_string(),
        cfg.linux_dir.join("bin").join("lib").to_string_lossy().to_string(),
    );
    env.insert(
        "PROOT_LOADER".to_string(),
        cfg.native_lib_dir
            .join(LOADER_LIB_NAME)
            .to_string_lossy()
            .to_string(),
    );
    env.insert(
        "PROOT_TMP_DIR".to_string(),
        cfg.linux_dir.join("tmp").to_string_lossy().to_string(),
    );
    env.insert("HOME".to_string(), GUEST_HOME.to_string());
    let old_path = env.get("PATH").cloned().unwrap_or_default();
    env.insert(
        "PATH".to_string(),
        if old_path.is_empty() {
            GUEST_PATH_PREFIX.to_string()
        } else {
            format!("{GUEST_PATH_PREFIX}:{old_path}")
        },
    );
    env.insert("TMPDIR".to_string(), sc_str.clone());
    if let Some(extras) = extra_env {
        for (k, v) in extras {
            env.insert(k.clone(), v.clone());
        }
    }

    let mut argv = vec![
        LINKER64.to_string(),
        proot.to_string_lossy().to_string(),
        "-r".to_string(),
        rootfs.to_string_lossy().to_string(),
        "-b".to_string(),
        format!("{ws_str}:/workspace"),
        "-b".to_string(),
        format!("{ws_str}:{ws_str}"),
        "-b".to_string(),
        format!("{sc_str}:{sc_str}"),
        "-b".to_string(),
        format!("{hh_str}:{hh_str}"),
    ];
    if let Some(eb) = extra_bind {
        argv.push("-b".to_string());
        argv.push(format!("{eb}:{eb}"));
    }
    argv.extend([
        "-b".to_string(),
        "/dev".to_string(),
        "-b".to_string(),
        "/proc".to_string(),
        "-0".to_string(),
        "--link2symlink".to_string(),
        "--sysvipc".to_string(),
        "-L".to_string(),
        format!("--kernel-release={FAKE_UTSNAME}"),
        "-w".to_string(),
        workdir,
    ]);
    for a in guest_argv {
        argv.push((*a).to_string());
    }
    Ok((argv, env))
}

pub fn exec_in_guest(command: &str, timeout_s: u64) -> serde_json::Value {
    exec_in_guest_inner(command, timeout_s, None)
}

/// Like `exec_in_guest`, but aborts — killing the guest command — when
/// `cancel` flips true. The Hermes supervisor uses this so a guest-tree
/// replacement can interrupt a long venv install instead of waiting for the
/// 20-minute timeout; the venv marker is only written on success, so a retry
/// re-runs the setup.
pub fn exec_in_guest_cancellable(
    command: &str,
    timeout_s: u64,
    cancel: &AtomicBool,
) -> serde_json::Value {
    exec_in_guest_inner(command, timeout_s, Some(cancel))
}

fn exec_in_guest_inner(
    command: &str,
    timeout_s: u64,
    cancel: Option<&AtomicBool>,
) -> serde_json::Value {
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    let (argv, env) = match build_guest_launch(&cfg, &["/bin/sh", "-c", command], None, None) {
        Ok(v) => v,
        Err(e) => return json!({ "ok": false, "error": e }),
    };

    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // A cancellable child gets its own process group so cancelling kills
    // proot AND the guest processes it traces. Killing only proot would
    // detach its tracees (pip and friends), which would keep running against
    // a guest tree that is being replaced.
    if cancel.is_some() {
        cmd.process_group(0);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": format!("spawn failed: {e}") }),
    };
    let child_pid = child.id();

    let stdout_handle = child.stdout.take().map(|mut s| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = s.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).to_string()
        })
    });
    let stderr_handle = child.stderr.take().map(|mut s| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = s.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).to_string()
        })
    });

    let deadline = Instant::now() + Duration::from_secs(timeout_s.max(1));
    let mut cancelled = false;
    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false) {
                    cancelled = true;
                    // Negative pid targets the whole process group, so the
                    // guest command proot was tracing dies too. Fall back to
                    // the direct child if the group is already gone.
                    if unsafe { libc::kill(-(child_pid as i32), libc::SIGKILL) } != 0 {
                        let _ = child.kill();
                    }
                    let _ = child.wait();
                    break None;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break None,
        }
    };

    match exit_status {
        None => {
            if let Some(h) = stdout_handle {
                let _ = h.join();
            }
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            if cancelled {
                json!({ "ok": false, "error": "cancelled" })
            } else {
                json!({ "ok": false, "error": "timeout" })
            }
        }
        Some(st) => {
            let stdout = stdout_handle.and_then(|h| h.join().ok()).unwrap_or_default();
            let stderr = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();
            let code = st.code().unwrap_or(-1);
            json!({
                "ok": st.success(),
                "exit": code,
                "stdout": stdout,
                "stderr": stderr,
            })
        }
    }
}

pub fn status(walk: bool) -> serde_json::Value {
    let cfg = match get_config() {
        Ok(c) => c,
        Err(_) => {
            return json!({
                "bootstrapped": false,
                "rootfs_exists": false,
                "distro": serde_json::Value::Null,
                "loader_ok": false,
                "size_mb": 0.0
            })
        }
    };
    let proot = cfg.linux_dir.join("bin").join("proot");
    let rootfs = cfg.linux_dir.join("rootfs");
    let os_release = rootfs.join("etc").join("os-release");
    let mut distro: Option<String> = None;
    if let Ok(text) = fs::read_to_string(&os_release) {
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("PRETTY_NAME=") {
                distro = Some(rest.trim().trim_matches('"').to_string());
                break;
            }
        }
    }
    let loader_ok = cfg.native_lib_dir.join(LOADER_LIB_NAME).exists();
    let size_mb = {
        let mut guard = size_cache().lock().unwrap();
        if walk {
            let mb = rootfs_size_mb(&rootfs);
            *guard = Some(mb);
            write_size_cache_file(&cfg.linux_dir, mb);
        } else if guard.is_none() {
            // Serve the persisted size on cold start so app-launch status
            // probes don't walk and stat() the entire rootfs + venv.
            if let Some(cached) = read_size_cache_file(&cfg.linux_dir) {
                *guard = Some(cached);
            } else {
                let mb = rootfs_size_mb(&rootfs);
                *guard = Some(mb);
                write_size_cache_file(&cfg.linux_dir, mb);
            }
        }
        guard.unwrap_or(0.0)
    };
    // A tree on disk that cannot run: an interrupted reset can leave
    // rootfs/etc/os-release without bin/proot. It is still the guest the user
    // installed — a same-distro reinstall repairs it in place, a distro swap
    // or a stale stamp replaces it — so callers must not treat it as blank.
    let guest_tree = os_release.exists();
    let installed = proot.exists() && guest_tree;
    // Report whether reinstalling would REPLACE the tree. This must mirror
    // bootstrap()'s decision exactly, or the destructive copy is a lie:
    //  - bundled Alpine rebuilds on a missing or different stamp;
    //  - a download guest (Ubuntu/Debian) keeps a stamp-less tree and only
    //    rebuilds when the stamp names a *different* rootfs or the tree is gone.
    // That covers a distro switch, a bundle bump (ALPINE_BUNDLE_STAMP changed
    // with a new image, which this PR's release notes tell releasers to make)
    // and a changed download pin — every case that takes the packages and the
    // Hermes venv inside the guest with it. Gated on the TREE, not on
    // `installed`: an incomplete tree is exactly the case that gets replaced.
    let stamp = read_stamp(&cfg.linux_dir);
    let expected = expected_rootfs_stamp(distro.as_deref());
    let bundled_guest = expected == Some(ALPINE_BUNDLE_STAMP);
    let reinstall_replaces = guest_tree
        && match expected {
            Some(want) => matches!(
                rootfs_action(
                    bundled_guest,
                    stamp.rootfs.as_deref(),
                    want,
                    if bundled_guest {
                        guest_tree
                    } else {
                        download_rootfs_complete(&rootfs)
                    },
                    proot.exists(),
                    cfg.linux_dir.join("bin").join("lib").join("libtalloc.so.2").exists()
                        && cfg.linux_dir.join("bin").join("lib").join("libandroid-shmem.so").exists(),
                ),
                RootfsAction::Rebuild
            ),
            // Unknown guest: never cry wolf.
            None => false,
        };
    json!({
        "bootstrapped": installed,
        "rootfs_exists": guest_tree,
        "guest_tree": guest_tree,
        "distro": distro,
        "loader_ok": loader_ok,
        "size_mb": size_mb,
        "reinstall_replaces": reinstall_replaces
    })
}

/// The rootfs stamp a freshly-provisioned guest of this PRETTY_NAME would get:
/// the bundle constant for Alpine, the pinned URL for a download.
fn expected_rootfs_stamp(pretty_name: Option<&str>) -> Option<&'static str> {
    let name = pretty_name.unwrap_or_default().to_ascii_lowercase();
    if name.contains("alpine") {
        Some(ALPINE_BUNDLE_STAMP)
    } else if name.contains("ubuntu") {
        Some(UBUNTU_URL)
    } else if name.contains("debian") {
        Some(DEBIAN_URL)
    } else {
        None
    }
}

pub fn reset() -> serde_json::Value {
    if let Ok(mut c) = size_cache().lock() {
        *c = None;
    }
    let cfg = match get_config() {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    invalidate_size_cache(&cfg.linux_dir);
    if !cfg.linux_dir.exists() {
        return json!({ "ok": true, "removed": true, "leftovers": [] });
    }
    let _ = fs::remove_dir_all(&cfg.linux_dir);
    let _ = fs::remove_file(cfg.linux_dir.join(STAMP_NAME));
    let mut leftovers = Vec::new();
    if let Ok(rd) = fs::read_dir(&cfg.linux_dir) {
        for ent in rd.flatten() {
            leftovers.push(ent.file_name().to_string_lossy().to_string());
        }
    }
    leftovers.sort();
    json!({
        "ok": true,
        "removed": leftovers.is_empty(),
        "leftovers": leftovers
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guest_shell_picks_bash_only_when_present() {
        let tmp = std::env::temp_dir().join("moch-guest-shell-test");
        let _ = fs::remove_dir_all(&tmp);
        // Stock Alpine: no bash anywhere -> /bin/sh.
        fs::create_dir_all(tmp.join("rootfs/bin")).unwrap();
        fs::write(tmp.join("rootfs/bin/sh"), "#!/bin/busybox").unwrap();
        assert_eq!(guest_shell_path(&tmp.join("rootfs")), "/bin/sh");
        // Ubuntu layout (usr/bin/bash) -> /bin/bash.
        fs::create_dir_all(tmp.join("rootfs/usr/bin")).unwrap();
        fs::write(tmp.join("rootfs/usr/bin/bash"), "ELF…").unwrap();
        assert_eq!(guest_shell_path(&tmp.join("rootfs")), "/bin/bash");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn check_member_blocks_escape_and_allows_guest_abs_symlink() {
        let dest = Path::new("/tmp/test-rootfs");
        assert!(check_tar_member(dest, Path::new("usr/bin/bash"), false, false, None).is_ok());
        assert!(check_tar_member(dest, Path::new("/etc/passwd"), false, false, None).is_err());
        assert!(check_tar_member(dest, Path::new("../evil"), false, false, None).is_err());
        // Guest-absolute symlink is allowed
        assert!(check_tar_member(
            dest,
            Path::new("etc/alternatives/awk"),
            true,
            false,
            Some(Path::new("/usr/bin/mawk"))
        )
        .is_ok());
        // Escaping relative symlink is blocked
        assert!(check_tar_member(
            dest,
            Path::new("bin/bad"),
            true,
            false,
            Some(Path::new("../../../etc/shadow"))
        )
        .is_err());
    }

    #[test]
    fn rootfs_action_matches_the_python_mirror_for_downloads() {
        use RootfsAction::*;
        let ubuntu = "https://example/ubuntu.tar.gz";
        // A download guest keeps a stamp-less tree — the rule the Python
        // mirror (test_linux_exec.py) pins, and the one status() must report
        // so a plain Ubuntu/Debian reinstall does not warn about data loss.
        assert_eq!(rootfs_action(false, None, ubuntu, true, true, true), Keep);
        assert_eq!(rootfs_action(true, None, ALPINE_BUNDLE_STAMP, true, true, true), Rebuild);
        // Matching stamp: keep, and still repairable in place when incomplete.
        assert_eq!(rootfs_action(false, Some(ubuntu), ubuntu, true, true, true), Keep);
        assert_eq!(rootfs_action(false, Some(ubuntu), ubuntu, true, false, false), Keep);
        assert_eq!(
            rootfs_action(true, Some(ALPINE_BUNDLE_STAMP), ALPINE_BUNDLE_STAMP, true, false, true),
            RepairInPlace
        );
        // A different stamp is a switch/bundle bump: rebuild either way.
        assert_eq!(rootfs_action(false, Some(ALPINE_BUNDLE_STAMP), ubuntu, true, true, true), Rebuild);
        assert_eq!(rootfs_action(true, Some(ubuntu), ALPINE_BUNDLE_STAMP, true, true, true), Rebuild);
        // No tree at all: rebuild.
        assert_eq!(rootfs_action(false, Some(ubuntu), ubuntu, false, true, true), Rebuild);
    }

    #[test]
    fn proot_pin_is_the_same_in_every_file() {
        // The proot pin lives in four files: here, the Python mirror, the
        // Alpine bundle script and the loader script. Termux drops each old
        // build when it publishes a new one, so the pin gets bumped under
        // pressure, and a file left behind is a 404 in some later build. The
        // expectations come from the constants here, so a bump never needs
        // to touch this test.
        let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let deb = PROOT_URL.rsplit('/').next().expect("proot url ends in a file name");
        for rel in [
            "../python-runtime/moch/linux_env.py",
            "../../scripts/package-alpine-guest.sh",
            "../../embedded/vendor-proot-loader.sh",
        ] {
            let text = std::fs::read_to_string(crate_dir.join(rel))
                .unwrap_or_else(|e| panic!("{rel}: {e}"));
            assert!(text.contains(deb), "{rel} does not pin {deb}");
        }
        // The loader script verifies its own hash (of the loader, not the
        // package), so only these two carry the package digest.
        for rel in ["../python-runtime/moch/linux_env.py", "../../scripts/package-alpine-guest.sh"] {
            let text = std::fs::read_to_string(crate_dir.join(rel))
                .unwrap_or_else(|e| panic!("{rel}: {e}"));
            assert!(text.contains(PROOT_SHA256), "{rel} does not carry the proot sha256");
        }
    }

    #[test]
    fn expected_rootfs_stamp_matches_each_guest() {
        assert_eq!(expected_rootfs_stamp(Some("Alpine Linux v3.22")), Some(ALPINE_BUNDLE_STAMP));
        assert_eq!(expected_rootfs_stamp(Some("Ubuntu 24.04.4 LTS")), Some(UBUNTU_URL));
        assert_eq!(expected_rootfs_stamp(Some("Debian GNU/Linux 12 (bookworm)")), Some(DEBIAN_URL));
        assert_eq!(expected_rootfs_stamp(None), None);
        assert_eq!(expected_rootfs_stamp(Some("Something Else")), None);
    }

    #[test]
    fn bundled_rootfs_action_repairs_in_place_instead_of_wiping() {
        use RootfsAction::*;
        // Matching stamp, complete tree: nothing to do.
        assert_eq!(bundled_rootfs_action(Some("s"), "s", true, true, true), Keep);
        // Matching stamp, rootfs intact, proot/shim gone: repair, never wipe —
        // the user's packages must survive a "reinstall".
        assert_eq!(bundled_rootfs_action(Some("s"), "s", true, false, true), RepairInPlace);
        assert_eq!(bundled_rootfs_action(Some("s"), "s", true, true, false), RepairInPlace);
        assert_eq!(bundled_rootfs_action(Some("s"), "s", true, false, false), RepairInPlace);
        // No tree left: rebuild from the bundle.
        assert_eq!(bundled_rootfs_action(Some("s"), "s", false, false, false), Rebuild);
        // Half-deleted tree (bin/proot + shims survived, rootfs/etc gone): an
        // interrupted reset. Must be REPLACED, not overlaid.
        assert_eq!(bundled_rootfs_action(Some("s"), "s", false, true, true), Rebuild);
        assert_eq!(bundled_rootfs_action(Some("s"), "s", false, true, false), Rebuild);
        // Another distro's stamp (a switch) or no stamp: rebuild.
        assert_eq!(bundled_rootfs_action(Some("other"), "s", true, true, true), Rebuild);
        assert_eq!(bundled_rootfs_action(None, "s", true, true, true), Rebuild);
    }

    #[test]
    fn resolve_guest_cwd_maps_workspace() {
        let tmp = std::env::temp_dir().join("moch-cwd-test");
        let proj = tmp.join("myproj");
        let _ = fs::create_dir_all(&proj);
        assert_eq!(resolve_guest_cwd(None, &tmp), ("/workspace".into(), None));
        assert_eq!(
            resolve_guest_cwd(Some(proj.to_str().unwrap()), &tmp),
            ("/workspace/myproj".into(), None)
        );
        assert_eq!(
            resolve_guest_cwd(Some("/workspace/../etc"), &tmp),
            ("/workspace".into(), None)
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    /// Real-rootfs extraction probe (on-demand, not CI): point
    /// MOCH_TEST_ROOTFS_TARBALL at a downloaded ubuntu-base / debian rootfs
    /// tarball and run with --ignored. Synthetic tiny tars cannot reproduce
    /// merged-usr symlinks, hardlink webs, or device nodes.
    #[test]
    #[ignore = "needs MOCH_TEST_ROOTFS_TARBALL pointing at a real distro tarball"]
    fn extracts_real_distro_rootfs() {
        let tarball = std::env::var("MOCH_TEST_ROOTFS_TARBALL")
            .expect("MOCH_TEST_ROOTFS_TARBALL must point at a real rootfs tarball");
        let dest = std::env::temp_dir().join(format!(
            "moch-real-rootfs-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dest);
        let res = extract_tar_auto(Path::new(&tarball), &dest);
        if let Err(e) = &res {
            eprintln!("EXTRACT FAILED for {tarball}: {e}");
        }
        res.expect("real rootfs tarball must extract");
        let os_release = fs::read_to_string(dest.join("etc/os-release"))
            .expect("extracted rootfs must carry etc/os-release");
        assert!(os_release.contains("PRETTY_NAME="), "os-release: {os_release}");
        eprintln!("os-release first line: {}", os_release.lines().next().unwrap_or(""));
        eprintln!("extracted to {}", dest.display());
    }

    /// Real-.deb extraction probe (on-demand): MOCH_TEST_DEB_DIR holds
    /// proot.deb / libtalloc.deb / shmem.deb downloaded from Termux.
    #[test]
    #[ignore = "needs MOCH_TEST_DEB_DIR with real Termux .deb files"]
    fn extracts_real_termux_debs() {
        let dir = PathBuf::from(
            std::env::var("MOCH_TEST_DEB_DIR").expect("MOCH_TEST_DEB_DIR must be set"),
        );
        for (deb_name, suffix) in [
            ("proot.deb", "usr/bin/proot"),
            ("libtalloc.deb", "libtalloc.so.2"),
            ("shmem.deb", "libandroid-shmem.so"),
        ] {
            let td = std::env::temp_dir().join(format!(
                "moch-deb-test-{}-{}",
                std::process::id(),
                deb_name
            ));
            let _ = fs::remove_dir_all(&td);
            let got = deb_extract_file(&dir.join(deb_name), &td, suffix);
            eprintln!("{deb_name} -> {got:?}");
            let p = got.expect("real deb must extract");
            assert!(p.exists() && p.metadata().unwrap().len() > 0, "{deb_name}: {p:?}");
            let _ = fs::remove_dir_all(&td);
        }
    }

    #[test]
    fn download_rootfs_complete_requires_os_release_and_dpkg() {
        let tmp = std::env::temp_dir().join(format!("moch-complete-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        // Neither file: not a guest.
        assert!(!download_rootfs_complete(&tmp));
        // os-release alone (an interrupted extract that got this far):
        // must NOT read as complete.
        fs::create_dir_all(tmp.join("etc")).unwrap();
        fs::write(tmp.join("etc/os-release"), "PRETTY_NAME=\"Ubuntu\"\n").unwrap();
        assert!(!download_rootfs_complete(&tmp));
        // dpkg present (merged-usr layout): complete.
        fs::create_dir_all(tmp.join("usr/bin")).unwrap();
        fs::write(tmp.join("usr/bin/dpkg"), "").unwrap();
        assert!(download_rootfs_complete(&tmp));
        // bin/dpkg layout also counts.
        let tmp2 = std::env::temp_dir().join(format!("moch-complete-test2-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp2);
        fs::create_dir_all(tmp2.join("etc")).unwrap();
        fs::write(tmp2.join("etc/os-release"), "PRETTY_NAME=\"Debian\"\n").unwrap();
        fs::create_dir_all(tmp2.join("bin")).unwrap();
        fs::write(tmp2.join("bin/dpkg"), "").unwrap();
        assert!(download_rootfs_complete(&tmp2));
        let _ = fs::remove_dir_all(&tmp);
        let _ = fs::remove_dir_all(&tmp2);
    }

    #[test]
    fn rootfs_size_disk_cache_roundtrip_and_invalidate() {
        let tmp = std::env::temp_dir().join(format!("moch-size-cache-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        assert_eq!(read_size_cache_file(&tmp), None);
        write_size_cache_file(&tmp, 123.4);
        assert_eq!(read_size_cache_file(&tmp), Some(123.4));
        invalidate_size_cache(&tmp);
        assert_eq!(read_size_cache_file(&tmp), None);
        let _ = fs::remove_dir_all(&tmp);
    }
}
