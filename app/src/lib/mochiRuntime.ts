/**
 * Local embedded Mochi runtime — TypeScript surface.
 *
 * Milestone 1 exposes read-only status (is the bundled CPython alive and what
 * version). The full bridge (sendMessage / streaming events / lifecycle) grows
 * here in Milestones 3-4; UI code should depend on this module, never on
 * NativeModules.HermesBridge directly.
 *
 * `HermesBridge` below is the NATIVE module name registered on the Kotlin side
 * (HermesBridgePackage.kt) — it is engine plumbing, pinned; do not rename it
 * here without renaming it there.
 */

import { NativeModules } from 'react-native'
import { DEFAULT_DISTRO, distroIdFromName } from './linuxDistro'

export interface MochiRuntimeStatus {
  running: boolean
  pythonVersion: string | null
  hermesVersion: string | null
}

export interface EmbeddedGatewayInfo {
  running: boolean
  ready: boolean
  port: number | null
  token: string | null
  workspace: string | null
  error: string | null
  /**
   * The Moch gateway (Rust, in-process — docs/RUST-GATEWAY.md §6): the app's
   * WebSocket dial target once it is up. `port`, `ready`, `token` and `error`
   * above keep their meaning — Hermes' gateway. Optional because an older
   * native build reports none of them; absent means "not available", and the
   * app dials Hermes directly (dialTransport.ts mochWsHost).
   */
  mochPort?: number | null
  /** True once the Moch gateway's port is bound and accepts a connection. */
  mochReady?: boolean
  /** Why the Moch gateway failed to start, when it did. */
  mochError?: string | null
  /** A non-fatal repair problem (e.g. the browser's MCP client). */
  warning?: string | null
}

interface HermesBridgeModule {
  status(): Promise<MochiRuntimeStatus>
  getGateway(): Promise<EmbeddedGatewayInfo | null>
  stop(): Promise<boolean>
  restart(): Promise<boolean>
  requestBatteryExemption(): Promise<'already' | 'requested'>
  linuxBootstrap(distro: string): Promise<{ ok: boolean; steps: string; error?: string }>
  /**
   * Exactly two JS arguments, always: the interop layer is name-keyed AND
   * exact-arity, so the optional timeout must be sent explicitly as null
   * (native default 30s) rather than omitted.
   */
  linuxExec(command: string, timeoutSec: number | null): Promise<LinuxExecResult>
  linuxStatus(): Promise<{ bootstrapped: boolean; sizeMb: number; distro: string; reinstallReplaces?: boolean; guestTree?: boolean }>
  linuxStatusLive(): Promise<{ bootstrapped: boolean; sizeMb: number; distro: string; reinstallReplaces?: boolean; guestTree?: boolean }>
  linuxReset(): Promise<boolean>
  linuxTermProbe(): Promise<{ pty: boolean; guest: boolean; shell: boolean; error?: string }>
  linuxTermStart(cols: number, rows: number): Promise<{ ok: boolean; alreadyRunning: boolean; error?: string }>
  linuxTermWrite(dataB64: string): Promise<boolean>
  linuxTermDrain(): Promise<{ chunks: string[]; alive: boolean }>
  linuxTermReplay(): Promise<{ chunk: string; alive: boolean }>
  linuxTermResize(cols: number, rows: number): Promise<boolean>
  linuxTermKill(): Promise<boolean>
  /**
   * Multi-session terminal (slice B). Optional on the interface: an OTA JS
   * bundle can run against an older APK whose bridge predates these methods,
   * and every wrapper below guards before calling — never a hard crash.
   */
  linuxTermStartSession?(
    sessionId: string,
    cwd: string | null,
    cols: number,
    rows: number,
  ): Promise<{ ok: boolean; alreadyRunning: boolean; error?: string }>
  linuxTermWriteSession?(sessionId: string, dataB64: string): Promise<boolean>
  linuxTermDrainSession?(sessionId: string): Promise<{ chunks: string[]; alive: boolean }>
  linuxTermReplaySession?(sessionId: string): Promise<{ chunk: string; alive: boolean }>
  linuxTermClearSession?(sessionId: string): Promise<boolean>
  linuxTermResizeSession?(sessionId: string, cols: number, rows: number): Promise<boolean>
  linuxTermKillSession?(sessionId: string): Promise<boolean>
  /** Native Rust OpenCode ensure (bypasses Hermes gateway when available). */
  opencodeEnsure?(
    password: string,
    launch: boolean,
  ): Promise<{
    ok: boolean
    started?: boolean
    error?: string
    log?: string
    browser_mcp?: { ok?: boolean; port?: number; error?: string }
  }>
  /** The embedded gateway's own log tail (proot child stdout/stderr). */
  runtimeLogTail?(maxChars: number): Promise<string>
  /** Install/verify Hermes Python runtime inside the proot Linux guest. */
  hermesEnsure?(): Promise<{ ok: boolean; error?: string }>
  /** Sync/extract the bundled Hermes app inside the guest (no package install). */
  hermesPrepare?(): Promise<{ ok: boolean; error?: string }>
  /** Persisted thinker mirror (native Application.onCreate reads this to skip
   *  booting the Hermes gateway when OpenCode is selected). */
  thinkerGet?(): Promise<string | null>
  thinkerSet?(thinker: string): Promise<boolean>
  /** Start or stop the Hermes gateway on demand (thinker switch). */
  hermesStart?(): Promise<boolean>
  hermesStop?(): Promise<boolean>
}


const bridge = NativeModules.HermesBridge as HermesBridgeModule | undefined

/**
 * Stop the background agent runtime — FULL teardown (BUG-129): the native
 * side removes the foreground service + its notification and exits the
 * process (the runtime IS the process; Chaquopy can't unload Python
 * in-process). The app closes shortly after resolve(); the next launch
 * auto-starts the runtime fresh. No TS behavior change — native semantics
 * only; this comment documents them.
 */
export function stopEmbeddedRuntime(): Promise<void> {
  if (!bridge) return Promise.resolve()
  return bridge.stop().then(() => undefined)
}

export function mochiRuntimeStatus(): Promise<MochiRuntimeStatus> {
  if (!bridge) return Promise.resolve({ running: false, pythonVersion: null, hermesVersion: null })
  return bridge.status()
}

/** Embedded gateway connection info; null when running under Expo Go / no native build. */
export function getEmbeddedGateway(): Promise<EmbeddedGatewayInfo | null> {
  if (!bridge) return Promise.resolve(null)
  return bridge.getGateway()
}

/** True runtime restart: the process relaunches itself with a fresh Python. */
export function restartEmbeddedRuntime(): Promise<void> {
  if (!bridge) return Promise.resolve()
  return bridge.restart().then(() => undefined)
}

/** Show the system's battery-optimization exemption dialog (user consent). */
export function requestBatteryExemption(): Promise<'already' | 'requested' | null> {
  if (!bridge) return Promise.resolve(null)
  return bridge.requestBatteryExemption()
}


// ---- Moch Linux (M7.5) ----

export interface LinuxGuestStatus {
  bootstrapped: boolean
  sizeMb: number
  distro: string
  /**
   * True when reinstalling would REPLACE the guest tree (a distro switch, or a
   * bundle/download pin change), not just repair it. Everything installed
   * inside the guest is lost, so confirm before bootstrapping.
   */
  reinstallReplaces?: boolean
  /**
   * True when a guest tree exists on disk even if it cannot run (an
   * interrupted reset can leave etc/os-release without bin/proot). bootstrap
   * repairs that tree in place or replaces it depending on the stamp, but it
   * is never a blank slate: treat it as the installed guest.
   */
  guestTree?: boolean
}

// Serialize guest-mutating filesystem operations (bootstrap / reset) so two
// triggers (e.g. Settings Linux row + OpenCode thinker switch) never race on
// the same rootfs directory.
let linuxFsTail: Promise<unknown> = Promise.resolve()

function enqueueLinuxFsOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = linuxFsTail.then(fn, fn)
  linuxFsTail = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

export function linuxReset(): Promise<boolean> {
  if (!bridge) return Promise.resolve(false)
  return enqueueLinuxFsOp(() => bridge.linuxReset())
}

export function linuxBootstrap(distro: string): Promise<{ ok: boolean; steps: string; error?: string } | null> {
  if (!bridge) return Promise.resolve(null)
  return enqueueLinuxFsOp(() => bridge.linuxBootstrap(distro))
}

/**
 * Bootstrap the default guest, tolerating an older native bridge. OTA ships
 * this JS to APKs whose pre-Alpine Rust bootstrap only knows ubuntu-24.04 /
 * debian-12 and rejects 'alpine' with "unsupported distro: alpine" — so try
 * DEFAULT_DISTRO first and fall back to ubuntu-24.04 on exactly that error.
 * A native that old has no bundled Alpine tree anyway; the user still gets a
 * working guest instead of a dead end.
 *
 * Fail closed on an existing guest: a bootstrap with a different distro id is
 * a *switch*, and the native side re-provisions by deleting the old rootfs —
 * every package and file inside it. Callers here only mean "make sure a guest
 * exists" (Settings while its status is still loading, the thinker steps), so
 * pin to the installed guest instead of silently replacing an Ubuntu/Debian
 * install with Alpine. An explicit switch goes through the Environment screen,
 * which confirms it first.
 */
export async function bootstrapDefaultDistro(): Promise<{
  ok: boolean
  steps: string
  error?: string
  /** True when an older native rejected Alpine and Ubuntu was installed instead. */
  fallback?: boolean
  /** True when an installed guest was re-bootstrapped in place (no switch). */
  existing?: boolean
} | null> {
  return bootstrapDistroInner({})
}

/**
 * Explicit, user-confirmed distro switch. Skips the installed-guest pin above
 * — callers must have shown a destructive confirmation first, because the
 * native side deletes the old rootfs (and everything installed in it).
 */
export async function bootstrapDistroSwitch(distro: string): Promise<{
  ok: boolean
  steps: string
  error?: string
} | null> {
  return bootstrapDistroInner({ switchTo: distro })
}

async function bootstrapDistroInner(opts: { switchTo?: string }): Promise<{
  ok: boolean
  steps: string
  error?: string
  fallback?: boolean
  existing?: boolean
} | null> {
  if (opts.switchTo) return linuxBootstrap(opts.switchTo)
  // If this throws, propagate: bootstrapping blind could wipe a guest we
  // could not see. Callers surface the error and the user retries.
  const st = await linuxStatus()
  // `bootstrapped` needs a runnable guest; `guestTree` is any rootfs on disk.
  // An interrupted reset leaves the tree (and every package in it) without
  // bin/proot, which the native side then repairs (or rebuilds, if the stamp
  // is stale). Pinning to the tree's distro keeps that a reinstall of the same
  // guest; falling through to DEFAULT_DISTRO would switch the user to Alpine.
  const onDisk = st?.distro ? distroIdFromName(st.distro) : null
  if (st?.bootstrapped || st?.guestTree) {
    const pinned = await linuxBootstrap(onDisk ?? DEFAULT_DISTRO)
    return pinned ? { ...pinned, existing: true } : pinned
  }
  const first = await linuxBootstrap(DEFAULT_DISTRO)
  if (!first || first.ok !== false || !/unsupported distro/i.test(first.error ?? '')) return first
  const second = await linuxBootstrap('ubuntu-24.04')
  return second ? { ...second, fallback: true } : second
}

export function hasNativeOpencodeEnsure(): boolean {
  return typeof bridge?.opencodeEnsure === 'function'
}

export function opencodeEnsureNative(
  password: string,
  launch: boolean,
): Promise<{
  ok: boolean
  started?: boolean
  error?: string
  log?: string
  browser_mcp?: { ok?: boolean; port?: number; error?: string }
} | null> {
  if (!bridge?.opencodeEnsure) return Promise.resolve(null)
  return bridge.opencodeEnsure(password, launch)
}

/** The embedded gateway's own log tail, or "" when there is none yet. */
export async function runtimeLogTail(maxChars = 20_000): Promise<string> {
  if (!bridge?.runtimeLogTail) return ''
  try {
    return (await bridge.runtimeLogTail(maxChars)) ?? ''
  } catch {
    return ''
  }
}

export function hermesEnsure(): Promise<{ ok: boolean; error?: string } | null> {
  if (!bridge?.hermesEnsure) return Promise.resolve(null)
  return enqueueLinuxFsOp(() => bridge.hermesEnsure!())
}

/** Sync the bundled Hermes app into the guest before JS-side provisioning. */
export function hermesPrepare(): Promise<{ ok: boolean; error?: string } | null> {
  if (!bridge?.hermesPrepare) return Promise.resolve(null)
  return enqueueLinuxFsOp(() => bridge.hermesPrepare!())
}

/** Native persisted thinker (for Application.onCreate Hermes-skip gating). */
export async function nativeThinkerGet(): Promise<string | null> {
  if (!bridge?.thinkerGet) return null
  try {
    return (await bridge.thinkerGet()) ?? null
  } catch {
    return null
  }
}

export async function nativeThinkerSet(thinker: string): Promise<boolean> {
  if (!bridge?.thinkerSet) return false
  try {
    return !!(await bridge.thinkerSet(thinker))
  } catch {
    return false
  }
}

/** Start the Hermes gateway on demand after switching back to the Moch thinker. */
export async function startHermesGateway(): Promise<boolean> {
  if (!bridge?.hermesStart) return false
  try {
    return !!(await bridge.hermesStart())
  } catch {
    return false
  }
}

/** Stop the Hermes gateway when switching to the OpenCode thinker. */
export async function stopHermesGateway(): Promise<boolean> {
  if (!bridge?.hermesStop) return false
  try {
    return !!(await bridge.hermesStop())
  } catch {
    return false
  }
}

export interface LinuxExecResult {
  ok: boolean
  stdout: string
  stderr: string
  error: string
  /** Guest exit code — present when the command actually ran to completion. */
  exit?: number
}

/**
 * Run one shell command inside the guest. `timeoutSec` (1..3600, null =
 * python's 30s default) rides through the native bridge, whose old hard-wired
 * 30s cap killed every real apt stage; pass a generous timeout for long
 * installs. Backward compatible: existing 1-arg callers keep the 30s default.
 */
export function linuxExec(command: string, timeoutSec?: number): Promise<LinuxExecResult | null> {
  if (!bridge) return Promise.resolve(null)
  return bridge.linuxExec(command, timeoutSec ?? null)
}

export function linuxStatus(): Promise<LinuxGuestStatus | null> {
  if (!bridge) return Promise.resolve(null)
  return bridge.linuxStatus()
}

/**
 * Uncached guest status (walks the rootfs for a live size). The periodic
 * Settings poll must use linuxStatus(): computing size_mb means stat()ing
 * every file of a full Ubuntu rootfs — seconds of GIL-hot Python inside the
 * app process, every poll, which starved the gateway loop and the JS thread
 * during sessions. Live walks are for the install wizard's progress display
 * only, where the rootfs is actually growing.
 */
export function linuxStatusLive(): Promise<LinuxGuestStatus | null> {
  if (!bridge) return Promise.resolve(null)
  return bridge.linuxStatusLive()
}

// ---- Interactive guest terminal (M9) ----

export interface LinuxTermProbe {
  pty: boolean
  guest: boolean
  shell: boolean
  error?: string
}

export interface LinuxTermDrain {
  chunks: string[]
  alive: boolean
}

export function linuxTermProbe(): Promise<LinuxTermProbe | null> {
  if (!bridge?.linuxTermProbe) return Promise.resolve(null)
  return bridge.linuxTermProbe()
}

export function linuxTermStart(
  cols: number,
  rows: number,
): Promise<{ ok: boolean; alreadyRunning: boolean; error?: string } | null> {
  if (!bridge?.linuxTermStart) return Promise.resolve(null)
  return bridge.linuxTermStart(cols, rows)
}

export function linuxTermWrite(dataB64: string): Promise<boolean> {
  if (!bridge?.linuxTermWrite) return Promise.resolve(false)
  return bridge.linuxTermWrite(dataB64).catch(() => false)
}

export function linuxTermDrain(): Promise<LinuxTermDrain | null> {
  if (!bridge?.linuxTermDrain) return Promise.resolve(null)
  return bridge.linuxTermDrain().catch(() => null)
}

export function linuxTermReplay(): Promise<{ chunk: string; alive: boolean } | null> {
  if (!bridge?.linuxTermReplay) return Promise.resolve(null)
  return bridge.linuxTermReplay().catch(() => null)
}

export function linuxTermResize(cols: number, rows: number): Promise<boolean> {
  if (!bridge?.linuxTermResize) return Promise.resolve(false)
  return bridge.linuxTermResize(cols, rows).catch(() => false)
}

export function linuxTermKill(): Promise<boolean> {
  if (!bridge?.linuxTermKill) return Promise.resolve(false)
  return bridge.linuxTermKill().catch(() => false)
}

// ---- Multi-session interactive terminals (slice B) ----
//
// One PTY per session id. The legacy functions above remain bound to
// python's `__default__` session (the hidden OpenCode server launch), so the
// Terminal screen can open its own isolated tabs without touching it.

export function linuxTermStartSession(
  sessionId: string,
  cwd: string | null,
  cols: number,
  rows: number,
): Promise<{ ok: boolean; alreadyRunning: boolean; error?: string } | null> {
  if (!bridge?.linuxTermStartSession) return Promise.resolve(null)
  return bridge
    .linuxTermStartSession(sessionId, cwd, cols, rows)
    .catch(() => null)
}

export function linuxTermWriteSession(sessionId: string, dataB64: string): Promise<boolean> {
  if (!bridge?.linuxTermWriteSession) return Promise.resolve(false)
  return bridge.linuxTermWriteSession(sessionId, dataB64).catch(() => false)
}

export function linuxTermDrainSession(sessionId: string): Promise<LinuxTermDrain | null> {
  if (!bridge?.linuxTermDrainSession) return Promise.resolve(null)
  return bridge.linuxTermDrainSession(sessionId).catch(() => null)
}

export function linuxTermReplaySession(
  sessionId: string,
): Promise<{ chunk: string; alive: boolean } | null> {
  if (!bridge?.linuxTermReplaySession) return Promise.resolve(null)
  return bridge.linuxTermReplaySession(sessionId).catch(() => null)
}

export function linuxTermClearSession(sessionId: string): Promise<boolean> {
  if (!bridge?.linuxTermClearSession) return Promise.resolve(false)
  return bridge.linuxTermClearSession(sessionId).catch(() => false)
}

export function linuxTermResizeSession(
  sessionId: string,
  cols: number,
  rows: number,
): Promise<boolean> {
  if (!bridge?.linuxTermResizeSession) return Promise.resolve(false)
  return bridge.linuxTermResizeSession(sessionId, cols, rows).catch(() => false)
}

export function linuxTermKillSession(sessionId: string): Promise<boolean> {
  if (!bridge?.linuxTermKillSession) return Promise.resolve(false)
  return bridge.linuxTermKillSession(sessionId).catch(() => false)
}
