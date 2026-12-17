/**
 * The Linux guest distro contract — ONE place that knows which distros exist
 * and which is the default. Onboarding, Settings and the thinker auto-install
 * paths all take their bootstrap distro from here, so "default" can never
 * drift between screens.
 *
 * `alpine` is the default AND the only offline guest: its whole tree (proot,
 * libs, rootfs) ships inside the APK as moch-alpine-guest.tgz and bootstraps
 * with zero downloads. ubuntu-24.04 / debian-12 keep the pinned
 * download-at-bootstrap flow.
 */
export type DistroId = 'alpine' | 'ubuntu-24.04' | 'debian-12'

export const DEFAULT_DISTRO: DistroId = 'alpine'

/**
 * Alpine detector. Accepts BOTH the bootstrap id ("alpine") and the guest's
 * reported PRETTY_NAME from linuxStatus ("Alpine Linux v3.22") — the OpenCode
 * installer (musl binary) and the package catalogue (apk vs apt) branch on
 * this at runtime.
 */
export function distroIsAlpine(distro: string | null | undefined): boolean {
  return /alpine/i.test(distro ?? '')
}

/**
 * Map a linuxStatus distro — the PRETTY_NAME from the guest's /etc/os-release
 * ("Alpine Linux v3.22", "Ubuntu 24.04.4 LTS") — back to a bootstrap DistroId.
 * status().distro is a display name, never an id: feeding it straight into
 * linuxBootstrap would try to install a distro called "Alpine Linux v3.22"
 * and fail. A bootstrapped guest is always one of the three installable
 * distros, so anything that is neither Alpine nor Debian is Ubuntu.
 *
 * Anything that is not a real guest gets the DEFAULT_DISTRO, not Ubuntu: the
 * Android bridge used to stringify a JSON null as "null" and an empty status
 * must never be read as "the user has Ubuntu".
 */
export function distroIdFromName(distro: string | null | undefined): DistroId {
  if (distroIsAlpine(distro)) return 'alpine'
  if (/debian/i.test(distro ?? '')) return 'debian-12'
  if (!distro || /^(null|undefined|)$/i.test(distro.trim())) return DEFAULT_DISTRO
  return 'ubuntu-24.04'
}
