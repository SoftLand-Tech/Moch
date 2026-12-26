/**
 * Thinker selection (ONBOARDING-V2): whose brain answers a chat.
 *
 * - `moch`     — the embedded hermes runtime on this phone (everything works).
 * - `opencode` — an OpenCode server running inside the Moch Linux guest; chat
 *                works, hermes-only surfaces (bots/crew/rooms/automations/
 *                browser) are hidden. OpenCode is designed to be useful without
 *                a subscription thanks to its free models; we never fake a
 *                provider.
 *
 * The choice is persisted and read by the chat transport. Switching is
 * explicit: a chat created under one thinker is never silently answered by the
 * other.
 */
import { atom } from 'nanostores'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { distroIsAlpine } from './linuxDistro'
import { disconnect as disconnectGateway } from './gateway'
import {
  bootstrapDefaultDistro,
  hermesPrepare,
  linuxExec,
  linuxStatus,
  nativeThinkerGet,
  nativeThinkerSet,
  startHermesGateway,
  stopHermesGateway,
} from './mochiRuntime'

export type Thinker = 'moch' | 'opencode'

const THINKER_KEY = 'hermes.thinker.v1'

export const thinkerAtom = atom<Thinker>('moch')

export async function loadThinker(): Promise<void> {
  try {
    const saved = await AsyncStorage.getItem(THINKER_KEY)
    if (saved === 'moch' || saved === 'opencode') {
      thinkerAtom.set(saved)
      // Keep the native mirror in sync so a process restart after an upgrade
      // knows which gateway (if any) Application.onCreate should boot.
      void nativeThinkerSet(saved)
      if (saved === 'opencode') {
        // Upgrade path: the native pref may still say moch on the first run
        // after this build lands, so Application.onCreate started Hermes.
        // Stop it now — OpenCode mode never waits on it.
        void stopHermesGateway()
        disconnectGateway()
      }
      return
    }
  } catch {
    // fall back to native pref below
  }
  const native = await nativeThinkerGet()
  if (native === 'moch' || native === 'opencode') {
    thinkerAtom.set(native)
    if (native === 'opencode') {
      void stopHermesGateway()
      disconnectGateway()
    }
    try {
      await AsyncStorage.setItem(THINKER_KEY, native)
    } catch {}
  }
}

export async function setThinker(t: Thinker): Promise<void> {
  thinkerAtom.set(t)
  // Native write first + awaited: the choice must survive an immediate restart
  // (Hermes gate in Application.onCreate reads this pref synchronously).
  try {
    await nativeThinkerSet(t)
  } catch {}
  if (t === 'moch') {
    void startHermesGateway()
  } else {
    // OpenCode owns its own native server path. Cancel any in-flight Hermes
    // boot wait and stop a Hermes gateway left over from a Moch session so it
    // cannot compete with OpenCode startup for proot/CPU.
    void stopHermesGateway()
    disconnectGateway()
  }
  try {
    await AsyncStorage.setItem(THINKER_KEY, t)
  } catch {
    // apply for this run
  }
}

import { File, Directory, Paths } from 'expo-file-system'
import { opencodePassword, OC_PORT } from './opencodeSecret'
import { ocEnsureServer } from './opencodeClient'
import { OC_BINARY_PROBE } from './ocLaunch'

export { opencodePassword }

/**
 * OpenCode in the guest. 127.0.0.1 + a fixed port; the password is generated
 * once (opencodeSecret.ts, shared with the transport) and persisted so a
 * restart of the app re-attaches instead of leaking a new server per launch.
 */
const OC_MODEL_KEY = 'hermes.opencode.model.v1'

export const opencodeModelAtom = atom<string>('')

export async function loadOpencodeModel(): Promise<void> {
  try {
    const m = await AsyncStorage.getItem(OC_MODEL_KEY)
    if (m) opencodeModelAtom.set(m)
  } catch {}
}

export async function setOpencodeModel(model: string): Promise<void> {
  opencodeModelAtom.set(model)
  try { await AsyncStorage.setItem(OC_MODEL_KEY, model) } catch {}
}

export interface GuestRunResult {
  ok: boolean
  code: number
  stdout: string
  stderr: string
}

/** Run one shell command inside the Moch Linux guest. */
export async function guestRun(command: string, timeoutMs = 60_000): Promise<GuestRunResult> {
  const r = await linuxExec(command, Math.max(1, Math.min(3600, Math.ceil(timeoutMs / 1000))))
  if (!r) return { ok: false, code: -1, stdout: '', stderr: 'guest bridge unavailable' }
  return { ok: !!r.ok, code: r.ok ? 0 : 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ?? '') }
}

/** Last positive opencodeInstalled() probe (epoch ms); 0 = never. */
let ocInstalledCacheAt = 0

/** Test seam — forget the cached positive probe (tests flip guest state). */
export function _resetOpencodeInstalledCacheForTests(): void {
  ocInstalledCacheAt = 0
}

/**
 * Host-side paths under the guest rootfs where the OpenCode binary can live.
 * Mirrors OC_BINARY_PROBE and opencode_sup.rs. We check these directly on the
 * host filesystem before ever spawning proot: on app restart a guest exec
 * (`opencode --version` under proot + Bun) is seconds of startup latency
 * before the server is even typed.
 */
const OC_HOST_BINARY_PATHS = [
  'usr/local/bin/opencode',
  'root/.opencode/bin/opencode',
  'root/.local/bin/opencode',
  'opt/opencode/bin/opencode',
  'usr/bin/opencode',
  'bin/opencode',
] as const

function opencodeInHostRootfs(): boolean {
  try {
    const hermesDir = new Directory(Paths.document, '.hermes')
    const rootfs = new Directory(new Directory(hermesDir, 'linux'), 'rootfs')
    if (!rootfs.exists) return false
    for (const rel of OC_HOST_BINARY_PATHS) {
      try {
        if (new File(rootfs, rel).exists) return true
      } catch {}
    }
  } catch {}
  return false
}

/**
 * True when the guest has a working opencode binary. Positive results are
 * cached for a minute: onboarding probes at mount and the ensure path probes
 * again, and each probe is a proot spawn plus a Bun `--version` exec —
 * seconds apiece on a phone. Misses are never cached (installing from the
 * terminal between checks must be seen immediately). The probe itself
 * checks known install locations, not just PATH (see OC_BINARY_PROBE).
 *
 * Fast path: inspect the guest rootfs on the host first (milliseconds, no
 * proot). Only fall back to the guest-shell probe when the binary is not at
 * a known drop location.
 */
export async function opencodeInstalled(): Promise<boolean> {
  if (ocInstalledCacheAt && Date.now() - ocInstalledCacheAt < 60_000) return true
  if (opencodeInHostRootfs()) {
    ocInstalledCacheAt = Date.now()
    return true
  }
  const r = await guestRun(OC_BINARY_PROBE, 20_000)
  const ok = r.ok && r.stdout.trim().length > 0
  if (ok) ocInstalledCacheAt = Date.now()
  return ok
}

/**
 * Install OpenCode inside the guest.
 *
 * Downloaded ON THE ANDROID SIDE straight into the guest's /tmp (through the
 * app's own filesystem — Chaquopy HOME and Expo Paths.document are the same
 * app-internal dir), then untarred in the guest. A freshly bootstrapped
 * rootfs has NO curl/wget, so the guest can never fetch it itself — and the
 * OpenCode choice must not depend on apt/apk. The Alpine guest (musl) gets
 * the -musl build; the glibc build dies at loader resolution there.
 */
export async function installOpencode(onProgress?: (pct: number) => void): Promise<GuestRunResult> {
  const hermesDir = new Directory(Paths.document, '.hermes')
  const rootfs = new Directory(new Directory(hermesDir, 'linux'), 'rootfs')
  if (!rootfs.exists) {
    return { ok: false, code: 1, stdout: '', stderr: 'The Linux guest is not installed — install it under Settings → Runtime & agent first.' }
  }
  const tmpDir = new Directory(rootfs, 'tmp')
  if (!tmpDir.exists) {
    return { ok: false, code: 1, stdout: '', stderr: 'The Linux guest looks broken (/tmp is missing) — reinstall it under Settings → Runtime & agent.' }
  }
  const st = await linuxStatus().catch(() => null)
  const alpine = distroIsAlpine(st?.distro)
  const variant = alpine ? 'opencode-linux-arm64-musl.tar.gz' : 'opencode-linux-arm64.tar.gz'
  const dest = new File(tmpDir, 'opencode-arm64.tgz')
  try {
    if (dest.exists) dest.delete()
    const task = File.createDownloadTask(
      `https://opencode.ai/update/api/latest/cli/opencode/${variant}`,
      dest,
      {
        onProgress: (p) => {
          if (p.totalBytes > 0) onProgress?.(Math.min(99, Math.round((p.bytesWritten / p.totalBytes) * 100)))
        },
      },
    )
    const file = await task.downloadAsync()
    if (!file) throw new Error('download stalled')
  } catch (e) {
    return { ok: false, code: 1, stdout: '', stderr: `Downloading OpenCode failed: ${e instanceof Error ? e.message : String(e)}` }
  }
  // Untar in the guest, then verify — the only shell the guest must run.
  const guestSteps = ['set -e', 'mkdir -p /usr/local/bin']
  if (alpine) {
    // The musl build's NEEDED list includes libstdc++.so.6 (verified against
    // the published tarball), and a stock Alpine minirootfs ships neither
    // g++ nor its runtime — install it before the binary's first exec
    // (--version). --wait matches the other apk writers; a failure here
    // still surfaces at the version probe below.
    guestSteps.push('apk --wait 1800 add --no-cache libstdc++')
  }
  guestSteps.push(
    'tar xzf /tmp/opencode-arm64.tgz -C /usr/local/bin opencode',
    'chmod +x /usr/local/bin/opencode',
    'rm -f /tmp/opencode-arm64.tgz',
    'opencode --version',
  )
  const r = await guestRun(guestSteps.join(' && '), 240_000)
  try { if (dest.exists) dest.delete() } catch {}
  if (r.ok) ocInstalledCacheAt = Date.now()
  return r
}

export type OcEnsureInstallStage = 'guest' | 'downloading'

export interface EnsureOpencodeOptions {
  autoInstallGuest?: boolean
  onStage?: (stage: OcEnsureInstallStage, pct?: number) => void
}

type EnsureOpencodeFlight = {
  autoInstallGuest: boolean
  guestMissing: boolean
  lastStage: { stage: OcEnsureInstallStage; pct?: number } | null
  listeners: Set<(stage: OcEnsureInstallStage, pct?: number) => void>
  promise: Promise<GuestRunResult>
}

let ensureOpencodeFlight: EnsureOpencodeFlight | null = null

async function runEnsureOpencodeInstalled(
  autoInstallGuest: boolean,
  onStage: (stage: OcEnsureInstallStage, pct?: number) => void,
  markGuestMissing: () => void,
): Promise<GuestRunResult> {
  const st = await linuxStatus()
  if (!st?.bootstrapped) {
    if (!autoInstallGuest) {
      markGuestMissing()
      return {
        ok: false,
        code: 1,
        stdout: '',
        stderr: 'The Linux guest is not installed — install it under Settings → Runtime & agent first.',
      }
    }
    onStage('guest')
    // bootstrapDefaultDistro: an OTA JS on a pre-Alpine native gets
    // "unsupported distro" for 'alpine' and falls back to ubuntu-24.04.
    const boot = await bootstrapDefaultDistro()
    if (!boot || !boot.ok) {
      const stepDetail = boot?.steps && boot.steps !== '[]' ? boot.steps : ''
      return { ok: false, code: 1, stdout: '', stderr: stepDetail || 'Failed to install the Linux guest.' }
    }
    const st2 = await linuxStatus()
    if (!st2?.bootstrapped) {
      return { ok: false, code: 1, stdout: '', stderr: 'The Linux guest did not finish installing.' }
    }
  }
  if (await opencodeInstalled()) {
    return { ok: true, code: 0, stdout: 'installed', stderr: '' }
  }
  onStage('downloading')
  return await installOpencode((pct) => onStage('downloading', pct))
}

/**
 * Ensure OpenCode (and optionally the Linux guest) is installed. Single-flighted
 * so concurrent callers never race on /tmp/opencode-arm64.tgz; if an in-flight
 * non-autoInstallGuest call fails only because the guest is missing, a waiting
 * `autoInstallGuest: true` caller proceeds to bootstrap and install.
 */
export async function ensureOpencodeInstalled(opts?: EnsureOpencodeOptions): Promise<GuestRunResult> {
  const wantGuest = !!opts?.autoInstallGuest
  for (;;) {
    if (ensureOpencodeFlight) {
      const flight = ensureOpencodeFlight
      if (opts?.onStage) {
        flight.listeners.add(opts.onStage)
        if (flight.lastStage) {
          try {
            opts.onStage(flight.lastStage.stage, flight.lastStage.pct)
          } catch {}
        }
      }
      const res = await flight.promise
      if (res.ok || !wantGuest || flight.autoInstallGuest || !flight.guestMissing) {
        return res
      }
      continue
    }
    const listeners = new Set<(stage: OcEnsureInstallStage, pct?: number) => void>()
    if (opts?.onStage) listeners.add(opts.onStage)
    const flight: EnsureOpencodeFlight = {
      autoInstallGuest: wantGuest,
      guestMissing: false,
      lastStage: null,
      listeners,
      promise: null as unknown as Promise<GuestRunResult>,
    }
    const emit = (stage: OcEnsureInstallStage, pct?: number) => {
      flight.lastStage = { stage, pct }
      for (const fn of listeners) {
        try {
          fn(stage, pct)
        } catch {}
      }
    }
    const promise = (async () => {
      try {
        return await runEnsureOpencodeInstalled(wantGuest, emit, () => {
          flight.guestMissing = true
        })
      } finally {
        if (ensureOpencodeFlight === flight) ensureOpencodeFlight = null
      }
    })()
    flight.promise = promise
    ensureOpencodeFlight = flight
    return await promise
  }
}

/**
 * Start (or re-attach to) the guest OpenCode server. Thin wrapper over
 * ocEnsureServer — the ONE launch path (typed into the terminal session
 * through the bridge, the only context proven on-device to keep the server
 * alive). This function USED to launch via `guestRun` itself (nohup … &),
 * which is exactly the orphaning launch that futex-aborts ~30s in — and
 * since onboarding calls THIS, the python-side fixes in 1.0.31–1.0.34 were
 * never exercised by the wizard's retries. Kept only for the onboarding
 * wizard's GuestRunResult shape.
 */
export async function startOpencodeServer(): Promise<GuestRunResult> {
  const r = await ocEnsureServer()
  if (r.ok) return { ok: true, code: 0, stdout: 'ready', stderr: '' }
  // Bring the real evidence back: the server log + version + processes
  // (the bracket pattern avoids pgrep/pkill matching their own shell).
  const diag = await guestRun(
    `echo '--- log ---'; tail -n 15 /root/opencode.log 2>/dev/null; ` +
      `echo '--- version ---'; opencode --version 2>&1 | head -3; ` +
      `echo '--- processes ---'; ps -ef 2>/dev/null | grep '[o]pencode' | head -5`,
    30_000,
  )
  return {
    ok: false,
    code: 1,
    stdout: '',
    stderr: (diag.stdout || '').trim() || r.error || 'The OpenCode server did not answer on the phone — try again, or reinstall it.',
  }
}

/** Stop the guest server (switching back to Moch). Best-effort. */
export async function stopOpencodeServer(): Promise<void> {
  // The bracket keeps the pattern from matching the killing shell itself.
  await guestRun(`pkill -f '[o]pencode serve' >/dev/null 2>&1 || true`, 30_000)
}

export interface OcDiagnosis {
  ok: boolean
  /** Plain-text transcript — shown verbatim in the wizard's diagnostics view. */
  report: string
}
/**
 * Step-by-step probe of everything the server start needs, in one guest
 * shell. When the start fails on a real phone, guessing from the error line
 * is slow — this returns the raw evidence (binary, writability, tools,
 * stale log, matching processes) so the next failure is an exact answer.
 */
export async function diagnoseOpencodeServer(): Promise<OcDiagnosis> {
  const probe = [
    `echo '--- user/home'; id; echo "HOME=$HOME"`,
    `echo '--- opencode'; command -v opencode; opencode --version 2>&1 | head -3`,
    `echo '--- binary'; ls -l /usr/local/bin/opencode 2>&1`,
    `echo '--- root-writable'; touch /root/.moch-write-test 2>&1 && echo WRITABLE && rm -f /root/.moch-write-test`,
    `echo '--- tools'; for t in nohup pgrep ss setsid sh; do command -v $t 2>/dev/null || echo "MISSING:$t"; done`,
    `echo '--- server-log'; tail -n 20 /root/opencode.log 2>&1`,
    `echo '--- processes'; ps -ef 2>/dev/null | grep '[o]pencode' | head -5; echo '(end)'`,
  ].join('; ')
  const r = await guestRun(probe, 45_000)
  const body = [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n').slice(-3500)
  return { ok: r.ok, report: body || '(the guest returned nothing — the bridge itself may be down)' }
}

/** Shell script that provisions the Moch/Hermes Python runtime inside the
 * guest. Run through the normal linuxExec bridge with a long timeout so the
 * actual apk/pip output (and failures) come back to the UI instead of being
 * hidden behind a native retry/state race. */
const MOCH_RUNTIME_SETUP_SH = `set -e
if [ ! -f /opt/moch-hermes/app/requirements-guest.txt ]; then
  echo "Moch runtime bundle is missing from the guest" >&2
  exit 9
fi
if command -v apk >/dev/null 2>&1; then
  if ! command -v bash >/dev/null 2>&1; then
    apk --wait 1800 add --no-cache bash
  fi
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
/opt/moch-hermes/venv/bin/python3 -c 'import fastapi'
echo MOCH_HERMES_READY
`

/**
 * Explicitly provision + start the Moch (Hermes) runtime in the guest.
 * Runs the setup visible through linuxExec (real staged errors), then starts
 * the supervised gateway. Safe to call repeatedly: the script fast-forwards
 * when the venv/packages already exist.
 */
export async function provisionMochRuntime(): Promise<GuestRunResult> {
  const prep = await hermesPrepare().catch(() => null)
  if (prep && !prep.ok) {
    return { ok: false, code: 1, stdout: '', stderr: prep.error || 'Could not prepare the Moch runtime bundle.' }
  }
  // Fast path: an existing venv that can import fastapi is already provisioned.
  // Without this, every explicit re-provision re-ran pip against the network
  // even when the runtime was intact (slow Connectors startup in OpenCode mode).
  const probe = await guestRun(
    `if [ -x /opt/moch-hermes/venv/bin/python3 ] && /opt/moch-hermes/venv/bin/python3 -c 'import fastapi' >/dev/null 2>&1; then echo MOCH_HERMES_READY; fi`,
    90_000,
  )
  const alreadyReady = probe.ok && probe.stdout.includes('MOCH_HERMES_READY')
  const r: GuestRunResult = alreadyReady
    ? { ok: true, code: 0, stdout: probe.stdout, stderr: '' }
    : await guestRun(MOCH_RUNTIME_SETUP_SH, 1_800_000)
  if (!r.ok) {
    const detail = (r.stderr || r.stdout || '').trim().slice(-1500)
    return { ...r, stderr: detail || r.stderr || 'Installing the Moch runtime failed.' }
  }
  const started = await startHermesGateway().catch(() => false)
  if (!started) {
    return { ok: false, code: 1, stdout: r.stdout, stderr: 'Moch runtime installed, but the embedded gateway could not be started.' }
  }
  return { ok: true, code: 0, stdout: 'installed', stderr: '' }
}

export function opencodeBaseUrl(): string {
  return `http://127.0.0.1:${OC_PORT}`
}
