import { atom } from 'nanostores'

/**
 * JS face of the Mobile Control Android bridge (`MobileControlModule.kt`)
 * and its loopback relay (`MobileRelay.kt`).
 *
 * No react-native import at module scope: the native module and the device
 * event emitter resolve lazily, so node-side tests (and an OTA JS bundle on an
 * older APK) can import this file without crashing.
 */

export type PolicyMode = 'all' | 'allowlist' | 'blocklist'

export interface MobileControlStatus {
  running: boolean
  port: number
  token: string | null
  lastError: string | null
  accessibilityEnabled: boolean
  enabled: boolean
  overlayEnabled: boolean
  traceEnabled: boolean
  policyMode: PolicyMode
  policyPackages: string[]
  stopRequested: boolean
  handoffRequestId: string | null
  overlayActive: boolean
  /** 'Display over other apps' (SYSTEM_ALERT_WINDOW) granted: the Android 10+
   * background-activity-start exemption used to launch apps while backgrounded. */
  displayOverOtherApps?: boolean
  /** Android 10+ requires SYSTEM_ALERT_WINDOW (or a visible window) to launch
   * activities while backgrounded. */
  backgroundLaunchNeedsOverlay?: boolean
}

export interface MobileApp {
  label: string
  package: string
}

export interface LocalModelStatus {
  ok: boolean
  error?: string
  running: boolean
  starting?: boolean
  port: number
  baseUrl: string
  pid: number
  modelPath: string
  modelPresent: boolean
  modelBytes: number
  modelGguf: boolean
  serverPresent: boolean
  serverPath: string | null
  guestInstalled: boolean
  logPath: string
  logTail?: string
  lastExit?: string | null
  installHint: string
  started?: boolean
  status?: unknown
}

export interface MobileSnapshot {
  ok: boolean
  app: string
  lines: string[]
  flagSecure: boolean
  sensitive: boolean
  allowed: boolean
  hasPassword: boolean
  width: number
  height: number
  /** True when the active window is Moch itself (settings/handoff). */
  ownApp?: boolean
  error?: string | null
}

export interface MobileActionResponse {
  ok: boolean
  message?: string
  accepted?: boolean
  error?: string
  png_base64?: string
  width?: number
  height?: number
  flagSecure?: boolean
}

export interface MobileTraceRecord {
  goal: string
  app_package: string
  screen_lines: string[]
  has_password?: boolean
  flag_secure?: boolean
  action: unknown
  outcome_success: boolean
  user_correction?: boolean | string | null
}

export interface MobileImportResult {
  ok: boolean
  modelPath?: string
  modelBytes?: number
  error?: string
}

export interface MobileHandoffRequest {
  requestId: string
  reason: string
  riskLevel: 'confirm' | 'sensitive' | 'secure_screen'
  mode: 'takeover' | 'approve'
  timeoutMs: number
}

/** The mobile safety prompt the user has not answered yet. */
export const mobileHandoffAtom = atom<MobileHandoffRequest | null>(null)

/** Last push-to-talk / voice error, surfaced on the Mobile Control screen. */
export const mobileVoiceAtom = atom<{ busy: 'recording' | 'transcribing' | null; error: string | null }>({
  busy: null,
  error: null,
})

type MobileNative = {
  status(): Promise<MobileControlStatus>
  ensureRunning(preferPort: number): Promise<MobileControlStatus>
  stop(): Promise<MobileControlStatus>
  setEnabled(enabled: boolean): Promise<MobileControlStatus>
  isAccessibilityEnabled(): Promise<boolean>
  openAccessibilitySettings(): Promise<boolean>
  openAppDetailsSettings(): Promise<boolean>
  isDisplayOverOtherAppsGranted(): Promise<boolean>
  openDisplayOverOtherAppsSettings(): Promise<boolean>
  setOverlayEnabled(enabled: boolean): Promise<MobileControlStatus>
  setTraceEnabled(enabled: boolean): Promise<MobileControlStatus>
  setPolicyMode(mode: PolicyMode): Promise<MobileControlStatus>
  setPolicyPackages(packages: string[]): Promise<MobileControlStatus>
  listLaunchableApps(): Promise<MobileApp[]>
  appendTrace(record: MobileTraceRecord): Promise<{ ok: boolean; written: boolean; reason?: string }>
  handoffAck?(requestId: string, accepted: boolean): void
  stopRequested(): Promise<boolean>
  requestStop(): Promise<MobileControlStatus>
  clearStop(): Promise<MobileControlStatus>
  localModelStatus(): Promise<LocalModelStatus>
  localModelStart(autoInstall: boolean): Promise<LocalModelStatus>
  localModelStop(): Promise<LocalModelStatus>
  importModel(uri: string): Promise<MobileImportResult>
}

type EmitterLike = {
  addListener(name: string, cb: (event: any) => void): { remove(): void }
}

let moduleOverride: MobileNative | null = null
let emitterOverride: EmitterLike | null = null
let cached: MobileNative | null | undefined
let handoffSub: { remove(): void } | null = null
let resolvedSub: { remove(): void } | null = null
const ackedHandoffIds = new Set<string>()

export function _useMobileControlForTests(native: MobileNative | null, emitter?: EmitterLike | null) {
  moduleOverride = native
  emitterOverride = emitter ?? null
  cached = undefined
  handoffSub?.remove()
  resolvedSub?.remove()
  handoffSub = null
  resolvedSub = null
  mobileHandoffAtom.set(null)
  ackedHandoffIds.clear()
}

/** The native module if this APK has it, else null. Never throws. */
export function maybeNative(): MobileNative | null {
  if (moduleOverride) return moduleOverride
  if (cached !== undefined) return cached
  try {
    const rn = require('react-native') as { NativeModules?: { MobileControl?: MobileNative } }
    cached = rn.NativeModules?.MobileControl ?? null
  } catch {
    cached = null
  }
  return cached
}

function nativeOrThrow(): MobileNative {
  const n = maybeNative()
  if (!n) throw new Error('Mobile Control is not available in this build — update the Moch app.')
  return n
}

function resolveEmitter(): EmitterLike | null {
  if (emitterOverride) return emitterOverride
  try {
    const rn = require('react-native') as { DeviceEventEmitter?: EmitterLike }
    return rn.DeviceEventEmitter ?? null
  } catch {
    return null
  }
}

/** Subscribe once (process lifetime) to the bridge's handoff events. */
export function armMobileEvents() {
  if (handoffSub && resolvedSub) return
  try {
    const e = resolveEmitter()
    if (!e) return
    if (!handoffSub) {
      handoffSub = e.addListener('mochMobileHandoff', (raw: any) => {
        if (!raw) return
        const req: MobileHandoffRequest = {
          requestId: String(raw.requestId ?? ''),
          reason: String(raw.reason ?? ''),
          riskLevel: raw.riskLevel === 'sensitive' || raw.riskLevel === 'secure_screen' ? raw.riskLevel : 'confirm',
          mode: raw.mode === 'approve' ? 'approve' : 'takeover',
          timeoutMs: Number(raw.timeoutMs ?? 60_000),
        }
        if (!req.requestId) return
        mobileHandoffAtom.set(req)
      })
    }
    if (!resolvedSub) {
      resolvedSub = e.addListener('mochMobileHandoffResolved', (raw: any) => {
        const id = String(raw?.requestId ?? '')
        if (id && mobileHandoffAtom.get()?.requestId === id) mobileHandoffAtom.set(null)
      })
    }
  } catch {
    // node-side test without an injected emitter
  }
}

/** Exactly-once answer for the native gate. */
export function ackMobileHandoff(requestId: string, accepted: boolean): boolean {
  if (!requestId || ackedHandoffIds.has(requestId)) return false
  ackedHandoffIds.add(requestId)
  try {
    maybeNative()?.handoffAck?.(requestId, accepted)
  } catch {
    return false
  }
  if (mobileHandoffAtom.get()?.requestId === requestId) mobileHandoffAtom.set(null)
  return true
}

// ── Native wrappers ────────────────────────────────────────────────────────

export const getMobileControlStatus = (): Promise<MobileControlStatus> => nativeOrThrow().status()
export const ensureMobileRelay = async (preferPort = 9338): Promise<MobileControlStatus> => {
  const n = nativeOrThrow()
  armMobileEvents()
  let st = await n.status()
  if (!st.running) st = await n.ensureRunning(preferPort)
  return st
}
export const stopMobileRelay = (): Promise<MobileControlStatus> => nativeOrThrow().stop()
export const setMobileControlEnabled = (enabled: boolean): Promise<MobileControlStatus> => nativeOrThrow().setEnabled(enabled)
export const isMobileAccessibilityEnabled = (): Promise<boolean> => nativeOrThrow().isAccessibilityEnabled()
export const openMobileAccessibilitySettings = (): Promise<boolean> => nativeOrThrow().openAccessibilitySettings()
export const openMobileAppDetailsSettings = (): Promise<boolean> => nativeOrThrow().openAppDetailsSettings()
export const isMobileDisplayOverOtherApps = (): Promise<boolean> => nativeOrThrow().isDisplayOverOtherAppsGranted()
export const openMobileDisplayOverOtherAppsSettings = (): Promise<boolean> => nativeOrThrow().openDisplayOverOtherAppsSettings()
export const setMobileOverlayEnabled = (enabled: boolean): Promise<MobileControlStatus> => nativeOrThrow().setOverlayEnabled(enabled)
export const setMobileTraceEnabled = (enabled: boolean): Promise<MobileControlStatus> => nativeOrThrow().setTraceEnabled(enabled)
export const setMobilePolicyMode = (mode: PolicyMode): Promise<MobileControlStatus> => nativeOrThrow().setPolicyMode(mode)
export const setMobilePolicyPackages = (packages: string[]): Promise<MobileControlStatus> => nativeOrThrow().setPolicyPackages(packages)
export const listMobileApps = (): Promise<MobileApp[]> => nativeOrThrow().listLaunchableApps()
export const isMobileStopRequested = (): Promise<boolean> => nativeOrThrow().stopRequested()
export const requestMobileStop = (): Promise<MobileControlStatus> => nativeOrThrow().requestStop()
export const clearMobileStop = (): Promise<MobileControlStatus> => nativeOrThrow().clearStop()
export const getLocalModelStatus = (): Promise<LocalModelStatus> => nativeOrThrow().localModelStatus()
export const startLocalModel = (autoInstall: boolean): Promise<LocalModelStatus> => nativeOrThrow().localModelStart(autoInstall)
export const stopLocalModel = (): Promise<LocalModelStatus> => nativeOrThrow().localModelStop()
export const importLocalModel = (uri: string): Promise<MobileImportResult> => nativeOrThrow().importModel(uri)

export async function appendMobileTrace(record: MobileTraceRecord): Promise<boolean> {
  try {
    const n = maybeNative()
    if (!n) return false
    const res = await n.appendTrace(record)
    return !!res?.written
  } catch {
    return false
  }
}

// ── Relay HTTP (loopback, token in the first path segment) ────────────────

export interface RelayEndpoint {
  port: number
  token: string
}

export function relayEndpoint(status: MobileControlStatus): RelayEndpoint {
  if (!status.running || !status.token || !status.port) {
    throw new Error('Mobile Control relay is not running — enable Mobile Control in Settings.')
  }
  return { port: status.port, token: status.token }
}

export async function mobileRelayCall(
  status: MobileControlStatus,
  route: string,
  body: unknown = {},
  timeoutMs = 130_000,
): Promise<MobileActionResponse> {
  const { port, token } = relayEndpoint(status)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/${token}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: controller.signal,
    })
    const text = await res.text()
    if (res.status === 403) throw new Error('Mobile Control relay rejected the token')
    let parsed: MobileActionResponse
    try {
      parsed = JSON.parse(text) as MobileActionResponse
    } catch {
      throw new Error(`Mobile Control relay returned invalid JSON (HTTP ${res.status})`)
    }
    if (!res.ok) {
      throw new Error(parsed.error || parsed.message || `Mobile Control relay HTTP ${res.status}`)
    }
    return parsed
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error('Mobile Control relay timed out')
    }
    throw e instanceof Error ? e : new Error(String(e))
  } finally {
    clearTimeout(timer)
  }
}

/** True when the relay response should never leave the device. */
export function snapshotIsProtected(s: MobileSnapshot): boolean {
  // Moch's own settings screen has a secureTextEntry key field; native already
  // reports hasPassword=false for ownApp, but guard here too.
  if (s.ownApp) return !!s.flagSecure
  return !!s.flagSecure || !!s.sensitive || !!s.hasPassword || s.allowed === false
}

/** The screen has no semantic content (canvas / WebView / splash). */
export function snapshotIsCanvas(s: MobileSnapshot): boolean {
  const lines = s.lines ?? []
  if (lines.length === 0) return true
  return lines.length === 1 && lines[0].includes('FLAG_SECURE')
}
