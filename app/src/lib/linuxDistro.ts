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
