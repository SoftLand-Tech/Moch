# Bundled Alpine guest — license and corresponding-source notice

`scripts/package-alpine-guest.sh` builds `moch-alpine-guest.tgz`, which ships
inside the APK and is unpacked on device as the default Moch Linux guest. The
bundle redistributes separately-built binaries — mere aggregation; Moch links
nothing against them and modifies none of them.

| Component | Version | License | License text | Corresponding source |
| --- | --- | --- | --- | --- |
| proot | 5.1.107.105 (.deb) | GPL-2.0-or-later | `proot-COPYING` | https://github.com/termux/proot/tree/v5.1.107.105 |
| libtalloc | 2.5.0 | LGPL-3.0-or-later | `LGPL-3.0.txt` | https://www.samba.org/ftp/talloc/talloc-2.5.0.tar.gz |
| libandroid-shmem | 0.7 | BSD-3-Clause | `libandroid-shmem-LICENSE` | https://github.com/termux/libandroid-shmem/tree/v0.7 |
| Alpine minirootfs | 3.22.8 | mixed (see below) | GPL-2.0 text in `proot-COPYING`; others per package | https://gitlab.alpinelinux.org/alpine/aports/-/tree/v3.22.8 |

The Alpine 3.22.8 minirootfs is assembled from Alpine's `main` repository. Its
base packages include:

- **BusyBox** — GPL-2.0-only; source: `main/busybox` in the aports tree above.
- **apk-tools** — GPL-2.0-only; source: `main/apk-tools` in the same tree.
- **musl** — MIT; source: `main/musl` in the same tree.
- **OpenSSL** — Apache-2.0; source: `main/openssl` in the same tree.

Every other package in the minirootfs is covered by its own license; the
corresponding source for each is in the same aports tree at tag `v3.22.8`.
The guest's package database (`/lib/apk/db/installed`) lists the installed
packages and their license fields.

The bundle is built only from the sha256-pinned artifacts named in
`scripts/package-alpine-guest.sh`; a moved or compromised upstream artifact
fails the build instead of shipping.

The LGPL-3.0 text in `LGPL-3.0.txt` incorporates the GNU GPLv3 by reference:
https://www.gnu.org/licenses/gpl-3.0.txt.
