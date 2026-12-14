#!/usr/bin/env bash
set -euo pipefail

# Bundle a READY-TO-RUN Alpine guest into the APK: proot + libtalloc +
# libandroid-shmem + an extracted Alpine minirootfs, packed as
# app/android/app/src/main/assets/moch-alpine-guest.tgz.
#
# The on-device bootstrap for distro "alpine" (rust linux_env) unpacks this
# bundle straight into the guest tree — ZERO network for the Alpine path:
# no Termux proot download, no Alpine rootfs download, nothing. Ubuntu and
# Debian keep their existing download-at-bootstrap flow.
#
# Every input is sha256-pinned, same fail-closed posture as the runtime's
# download_and_verify: a moved/compromised upstream artifact fails the BUILD,
# never ships. Alpine is pinned to the v3.22 branch (Python 3.12 there — the
# minor the guest Hermes runtime targets); proot/libtalloc/shmem are the exact
# pins linux_env.rs already carries.
#
# Layout of the bundle (matches the on-device guest tree exactly, so one
# extraction installs it):
#   bin/proot
#   bin/lib/libtalloc.so.2
#   bin/lib/libandroid-shmem.so
#   rootfs/…
#
# ── Licensing / corresponding source ────────────────────────────────────────
# The bundle redistributes separately-built binaries (mere aggregation; Moch
# links nothing against them and modifies none of them):
#   • proot 5.1.107.105 — GPL-2.0-or-later (STMicroelectronics / Termux).
#     License: embedded/licenses/proot-COPYING.
#     Source: https://github.com/termux/proot/tree/v5.1.107.105
#   • libtalloc 2.5.0 — LGPL-3.0-or-later (Samba team).
#     License: embedded/licenses/LGPL-3.0.txt.
#     Source: https://www.samba.org/ftp/talloc/talloc-2.5.0.tar.gz
#   • libandroid-shmem 0.7 — BSD-3-Clause (Termux).
#     License: embedded/licenses/libandroid-shmem-LICENSE.
#     Source: https://github.com/termux/libandroid-shmem/tree/v0.7
#   • Alpine 3.22.8 minirootfs — BusyBox and apk-tools (GPL-2.0), musl (MIT),
#     OpenSSL (Apache-2.0) and the rest of Alpine's base packages.
#     Source: https://gitlab.alpinelinux.org/alpine/aports/-/tree/v3.22.8
# Full notice: embedded/licenses/GUEST-BUNDLE-NOTICE.md.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ASSETS_DIR="$ROOT/app/android/app/src/main/assets"
OUT="$ASSETS_DIR/moch-alpine-guest.tgz"
CACHE="${MOCH_ALPINE_CACHE:-$ROOT/.alpine-guest-cache}"

ALPINE_URL="https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/aarch64/alpine-minirootfs-3.22.8-aarch64.tar.gz"
ALPINE_SHA256="36091efacd083c1cf5a8c837272530bff4fc72db1fbfdef559f52de0d890bca4"
# Termux keeps only the newest build of each package, so the proot pin starts
# returning 404 the moment they rebuild it (5.1.107.104 replaced 103 the same
# way). When it does, bump it here, in app/rust-runtime/src/linux_env.rs, in
# app/python-runtime/moch/linux_env.py and in embedded/vendor-proot-loader.sh
# together; the hash comes from Termux's own Packages index.
PROOT_URL="https://packages.termux.dev/apt/termux-main/pool/main/p/proot/proot_5.1.107.105_aarch64.deb"
PROOT_SHA256="da329490a50b9708d3be17357013cb3cd1c20b84c1849b51d437cb19ea2b1439"
LIBTALLOC_URL="https://packages.termux.dev/apt/termux-main/pool/main/libt/libtalloc/libtalloc_2.5.0_aarch64.deb"
LIBTALLOC_SHA256="556591f43bb773ad8777e1a29522640866a55f95dab71914418b94a8c58ad5a7"
SHMEM_URL="https://packages.termux.dev/apt/termux-main/pool/main/liba/libandroid-shmem/libandroid-shmem_0.7_aarch64.deb"
SHMEM_SHA256="0da3a24d558b93c92bcf8d611e0826a99ff96e396b148e6cdf33b47c47c57ff6"

log() { printf '[alpine-guest] %s\n' "$*"; }

# sha256 digest without assuming GNU coreutils: macOS has shasum, alpine has
# sha256sum, openssl is the last-resort fallback (same posture as install.sh).
sha256_of() { # file -> lowercase hex digest
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  fi
}

fetch_pinned() { # url sha256 dest
  local url="$1" sha="$2" dest="$3"
  if [ -f "$dest" ] && [ "$(sha256_of "$dest")" = "$sha" ]; then
    log "cached: $(basename "$dest")"
    return
  fi
  log "downloading $(basename "$dest")…"
  mkdir -p "$(dirname "$dest")"
  curl -fsSL --retry 3 --retry-delay 2 -A "Moch/1.0" "$url" -o "$dest"
  [ "$(sha256_of "$dest")" = "$sha" ] || {
    log "sha256 MISMATCH: $(basename "$dest")" >&2
    exit 1
  }
  log "sha256 ok: $(basename "$dest")"
}

# Extract the one file whose basename matches $2 out of the .deb at $1 into $3.
# Termux debs carry soname symlinks (libtalloc.so.2 -> libtalloc.so.2.5.0), so
# match symlinks too and dereference on copy — the same shape the on-device
# Rust deb_extract_file produces via fs::copy.
deb_extract_file() { # deb basename dest
  local deb="$1" name="$2" dest="$3" work
  work="$(mktemp -d)"
  (
    cd "$work"
    ar x "$deb"
    mkdir -p root
    tar -xJf data.tar.xz -C root
  )
  local hit
  hit="$(find "$work/root" \( -type f -o -type l \) -name "$name" -print -quit)"
  if [ -z "$hit" ]; then
    rm -rf "$work"
    echo "[alpine-guest] $name not found in $(basename "$deb")" >&2
    exit 1
  fi
  cp -L "$hit" "$dest"
  rm -rf "$work"
}

mkdir -p "$ASSETS_DIR" "$CACHE"
STAGING="$(mktemp -d)"
trap 'rm -rf "$STAGING"' EXIT

fetch_pinned "$ALPINE_URL" "$ALPINE_SHA256" "$CACHE/alpine-minirootfs.tar.gz"
fetch_pinned "$PROOT_URL" "$PROOT_SHA256" "$CACHE/proot.deb"
fetch_pinned "$LIBTALLOC_URL" "$LIBTALLOC_SHA256" "$CACHE/libtalloc.deb"
fetch_pinned "$SHMEM_URL" "$SHMEM_SHA256" "$CACHE/libandroid-shmem.deb"

log "staging guest tree…"
mkdir -p "$STAGING/bin/lib" "$STAGING/rootfs"
deb_extract_file "$CACHE/proot.deb" proot "$STAGING/bin/proot"
deb_extract_file "$CACHE/libtalloc.deb" libtalloc.so.2 "$STAGING/bin/lib/libtalloc.so.2"
deb_extract_file "$CACHE/libandroid-shmem.deb" libandroid-shmem.so "$STAGING/bin/lib/libandroid-shmem.so"
chmod 0755 "$STAGING/bin/proot"
chmod 0644 "$STAGING/bin/lib/libtalloc.so.2" "$STAGING/bin/lib/libandroid-shmem.so"
tar -xzf "$CACHE/alpine-minirootfs.tar.gz" -C "$STAGING/rootfs"

# The guest tree must carry an os-release (the runtime's bootstrap sentinel)
# or the bundle would install into a tree status() calls uninstalled.
test -s "$STAGING/rootfs/etc/os-release"

log "packing $(basename "$OUT")…"
tar -C "$STAGING" -czf "$OUT" bin rootfs
ls -lh "$OUT"
