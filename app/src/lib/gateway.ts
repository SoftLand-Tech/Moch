import { atom, computed } from 'nanostores'
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import { JsonRpcGatewayClient, type GatewayEvent, type ConnectionState, type ServerRequest } from '../protocol/json-rpc-gateway'
import { RnWebSocketAdapter } from '../protocol/rn-socket'
import { log } from './log'
import { getEmbeddedGateway } from './mochiRuntime'
import { isLoopbackHost, isPrivateHost, normalizeHost } from './transportGate'

// Host normalization moved to transportGate.ts (pure, node-loadable — pairing.ts
// and the scripts suites need it); re-exported here so existing callers are untouched.
export { normalizeHost } from './transportGate'
// Dial-transport helpers (URL/header builders, handshake-refusal detection,
// redaction) moved to dialTransport.ts — pure, node-loadable for the same
// reason; redactedUrl stays re-exported for gateway's existing callers.
export { redactedUrl } from './dialTransport'
import { buildDialUrl, buildDialHeaders, decideForegroundAction, isHandshakeRefusal, mochWsHost, redactedUrl, sanitizeWsHost, withWsHost } from './dialTransport'

export interface ConnConfig {
  host: string // "127.0.0.1:9119" or "myserver.tailnet.ts.net:443"
  token: string
  tls: boolean
  /**
   * The WebSocket dial target, when it differs from `host` (the in-process
   * Moch gateway — docs/RUST-GATEWAY.md §7). Set only for the embedded
   * runtime, to `127.0.0.1:<mochPort>`, and only by dial() from the LIVE
   * runtime info. `host` keeps its meaning: REST calls (http.ts) and the
   * backend fingerprint (backendIdentity.ts) keep using it, so `wsHost` is
   * never an identity host and is never persisted. Absent (older runtime,
   * gateway not ready) → the socket dials `host`, exactly as before.
   */
  wsHost?: string
  /** Machine label for the saved list (from the QR's name=). Optional. */
  name?: string
  /** C-05 (#95): set ONLY after the user explicitly confirmed a plaintext
   *  connection to this PUBLIC host in the pairing dialog. Never set for
   *  private hosts — the documented LAN plaintext flow needs no flag — and
   *  never persisted anywhere except the remembered-server entry. */
  plaintextConfirmed?: boolean
}

const HOST_KEY = 'hermes.connection.host.v2'
const TLS_KEY = 'hermes.connection.tls.v2'
const TOKEN_KEY = 'hermes.gateway.token'
const LEGACY_KEY = 'hermes.connection.v1'

// Remembered computers — the list survives pairing more than one machine.
const SERVERS_KEY = 'hermes.servers.v1'
const ACTIVE_SERVER_KEY = 'hermes.activeServer.v1'
const SERVER_TOKEN_PREFIX = 'hermes.server.token.'

/** A paired computer. Tokens live per-id in SecureStore, never in this list. */
export interface SavedServer {
  id: string
  name: string
  host: string
  tls: boolean
  addedAt: number
  lastUsedAt: number
  /** C-05: the user once confirmed a plaintext connection to this (public)
   *  host — the only way a saved tls=false public server may redial. */
  plaintextConfirmed?: boolean
}

export const servers = atom<SavedServer[]>([])
export const activeServerId = atom<string | null>(null)

export const connectionState = atom<ConnectionState>('idle')
export const connConfig = atom<ConnConfig | null>(null)
export const gatewayError = atom<string | null>(null)
export const reconnectAttempt = atom(0)
/** True while `connectThisPhone` is waiting for the embedded runtime's
 *  gateway to come up — the window where `connectionState` is still `idle`
 *  (nothing has been dialed yet) but the agent IS starting. The boot banner
 *  reads it so "Starting your agent…" shows from the first frame of boot,
 *  not only once the first dial begins. */
export const embeddedBootPending = atom(false)
/** True while an automatic reconnect timer is armed. The boot veil uses this
 *  with `reconnectAttempt` to distinguish "the first refusal is being retried
 *  right now" (keep showing the connecting treatment) from a terminal failure
 *  that threw before `failOnce` could schedule anything (runtime boot error,
 *  refused plaintext config) — that one must show the failure UI immediately. */
export const retryPending = atom(false)
export const isConnected = computed(connectionState, (s) => s === 'open')
/** True once any dial has fully opened this app run. The boot connection
 *  veil only owns the screen BEFORE the first successful connect — after
 *  that, mid-session drops degrade to the chat screen's own offline banner
 *  instead of covering the whole app (BUG-005). */
export const everConnected = atom(false)
// Back-compat alias (old code imported `connected`)
export const connected = isConnected

let client: JsonRpcGatewayClient | null = null
let stopEvents: (() => void) | null = null
let stopState: (() => void) | null = null
let stopRequests: (() => void) | null = null
let wantConnection = false
let wantLocalBoot = false
let lastConfig: ConnConfig | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let connectGen = 0
let manualClose = false
let phoneConnectInFlight: Promise<void> | null = null
let dialWaitDepth = 0
let bootWakeEpoch = 0
const bootSleepWaiters = new Set<() => void>()

function wakeEmbeddedPolls(): void {
  bootWakeEpoch++
  if (!bootSleepWaiters.size) return
  for (const wake of [...bootSleepWaiters]) wake()
}

function sleepWakeable(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      bootSleepWaiters.delete(finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    bootSleepWaiters.add(finish)
  })
}

async function waitForEmbeddedReady(opts: {
  timeoutMs: number
  pollMs: number
  foregroundGraceMs?: number
  shouldAbort?: () => boolean
}): Promise<{ ready: boolean; running: boolean; port: number; token: string; wsHost?: string } | null> {
  let deadline = Date.now() + opts.timeoutMs
  let grantedForegroundGrace = false
  const foregroundGraceMs = opts.foregroundGraceMs ?? 0
  const probe = async () => {
    const g = await getEmbeddedGateway().catch(() => null)
    if (g?.error) throw new Error(`embedded runtime failed: ${String(g.error).slice(0, 400)}`)
    if (g?.running && g.ready && g.port && g.token) {
      // The Moch gateway's dial target rides along with the probe that wins
      // the wait: it is the freshest reading at connect time. A dial that
      // began while the runtime was still initialising has none of its own.
      const wsHost = mochWsHost(g)
      return { ready: true, running: true, port: g.port, token: g.token, ...(wsHost ? { wsHost } : {}) }
    }
    return null
  }
  while (Date.now() < deadline) {
    if (opts.shouldAbort?.()) return null
    const hit = await probe()
    if (hit) return hit
    if (opts.shouldAbort?.()) return null
    const epochBeforeSleep = bootWakeEpoch
    await sleepWakeable(opts.pollMs)
    // Background suspension can expire the wall-clock deadline while the timer
    // slept; if foregrounding just woke us while still waiting, grant one
    // bounded foreground grace window so the runtime gets live CPU ticks.
    if (
      foregroundGraceMs > 0 &&
      !grantedForegroundGrace &&
      bootWakeEpoch !== epochBeforeSleep &&
      Date.now() >= deadline &&
      !opts.shouldAbort?.()
    ) {
      grantedForegroundGrace = true
      deadline = Date.now() + foregroundGraceMs
    }
  }
  // Background suspension can expire the wall-clock deadline while the timer
  // slept; always probe once more on wakeup before declaring a timeout.
  if (opts.shouldAbort?.()) return null
  return await probe()
}
// Serializes the per-dial persistence writes (saveConfig + upsertServer) so
// overlapping dials can't interleave upsertServer's server-list
// read-modify-write. The writes OVERLAP the WebSocket handshake — they never
// gate it — but stay ordered with respect to each other.
let persistChain: Promise<void> = Promise.resolve()

type DialHook = (c: ConnConfig) => Promise<void>
const dialHooks = new Set<DialHook>()
/**
 * Register a callback that runs on every dial with the VALIDATED config,
 * before the handshake and the persist chain. Backend-identity scoping
 * (backendIdentity.ts) hangs off this so every dial path — boot connect,
 * deep-link pair, saved-server switch, reconnect retry — re-checks without
 * gateway importing the cache modules (they import gateway; a direct import
 * here would be a cycle). A throwing hook is logged and skipped: it must
 * never block connecting.
 */
export function onDialConfig(hook: DialHook): () => void {
  dialHooks.add(hook)
  return () => { dialHooks.delete(hook) }
}

type EventSink = (e: GatewayEvent) => void
const sinks = new Set<EventSink>()
export function onEvent(sink: EventSink): () => void {
  sinks.add(sink)
  return () => { sinks.delete(sink) }
}
function dispatch(e: GatewayEvent) {
  for (const s of sinks) {
    try { s(e) } catch (err) { log('error', 'gateway', `sink threw: ${String(err)}`) }
  }
}

type RequestSink = (req: ServerRequest) => boolean | void
const requestSinks = new Set<RequestSink>()
/**
 * Register a handler for server->client requests (approval, clarify, sudo,
 * secret, ...). Return `false` to decline; an unhandled request is answered
 * `-32601` so the backend stops waiting instead of burning its deadline.
 */
export function onServerRequest(sink: RequestSink): () => void {
  requestSinks.add(sink)
  return () => { requestSinks.delete(sink) }
}
function dispatchRequest(req: ServerRequest): boolean {
  for (const s of requestSinks) {
    let accepted: boolean | void
    try {
      accepted = s(req)
    } catch (err) {
      log('error', 'gateway', `server-request handler threw for ${req.method}: ${String(err)}`)
      return false
    }
    if (accepted !== false) return true
  }
  return false
}

export function validateConfig(c: ConnConfig): ConnConfig {
  const host = normalizeHost(c.host)
  const token = c.token.trim()
  if (!token) throw new Error('Enter the token.')
  if (token.length > 4096) throw new Error('Token too long.')
  const name = (c.name ?? '').trim().slice(0, 40)
  // The Moch gateway's dial target survives validation only as a loopback
  // host; anything else (absent, stale, foreign) is dropped, and the socket
  // dials `host` as it always did.
  const wsHost = sanitizeWsHost(c.wsHost)
  return {
    host, token, tls: !!c.tls,
    ...(name ? { name } : {}),
    ...(c.plaintextConfirmed ? { plaintextConfirmed: true } : {}),
    ...(wsHost ? { wsHost } : {}),
  }
}

// ---- dial transport (C-02: token off the URL) --------------------------------------
// The dial URL comes in two forms: 'headers' carries the session/push tokens
// in X-Hermes-Session-Token / X-Hermes-Push-Token upgrade headers (they never
// appear in a URL, so no proxy access log or browser history sees them); the
// relay routes header-auth phones and rewrites the FORWARDED request line for
// the home. 'query' is the legacy ?token=&push= form every older peer
// understands — kept as the fallback dial() retries once on refusal.
export type DialTransport = 'headers' | 'query'
let headerDial = true
let pendingDialHeaders: Record<string, string> | null = null
let lastDialTransport: DialTransport | null = null
/** Test seam: force the legacy query transport (simulates old-peer-only). */
export function _setHeaderDialForTests(v: boolean): void { headerDial = v }
/** Which transport the last SUCCESSFUL dial used (null before the first). */
export function lastDialMode(): DialTransport | null { return lastDialTransport }

function currentPushToken(): string | null {
  // `./push` is required LAZILY, never imported: plain-node suites import
  // this module, and push.ts drags in expo/react-native modules that cannot
  // load outside the app runtime.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const push = require('./push') as typeof import('./push') | undefined
    return push?.currentPushToken?.() ?? null
  } catch {
    return null
  }
}

function wsUrl(c: ConnConfig, mode: DialTransport): string {
  return buildDialUrl(c, mode, currentPushToken(), PUSHFP_SALT)
}

/** Per-process salt so push-token fingerprints can't be correlated across installs. */
const PUSHFP_SALT = Math.random().toString(36).slice(2)

function dialHeaders(c: ConnConfig): Record<string, string> {
  return buildDialHeaders(c, currentPushToken())
}

// isLocalHost lives on as isPrivateHost in transportGate.ts (same predicate,
// hardened for IPv6 literals); gateway's embedded-runtime detection below
// uses it unchanged.

async function secureAvailable(): Promise<boolean> {
  try { return await SecureStore.isAvailableAsync() } catch { return false }
}

// ---- Remembered computers --------------------------------------------------

function newServerId(): string {
  return `srv_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

async function readServerList(): Promise<SavedServer[]> {
  try {
    const raw = await AsyncStorage.getItem(SERVERS_KEY)
    const parsed = raw ? (JSON.parse(raw) as SavedServer[]) : []
    return Array.isArray(parsed) ? parsed.filter((s) => s && s.id && s.host) : []
  } catch {
    return []
  }
}

async function writeServerList(list: SavedServer[]): Promise<void> {
  await AsyncStorage.setItem(SERVERS_KEY, JSON.stringify(list))
  servers.set(list)
}

async function readTokenFor(id: string): Promise<string | null> {
  const key = SERVER_TOKEN_PREFIX + id
  if (await secureAvailable()) {
    try { return await SecureStore.getItemAsync(key) } catch { return null }
  }
  try { return await AsyncStorage.getItem(key) } catch { return null }
}

async function writeTokenFor(id: string, token: string): Promise<void> {
  const key = SERVER_TOKEN_PREFIX + id
  if (await secureAvailable()) {
    await SecureStore.setItemAsync(key, token)
    return
  }
  // BUG-071: say so — a silent plaintext fallback is a security posture
  // change the user should be able to see in the logs.
  log('warn', 'auth', `SecureStore unavailable — per-server token stored in PLAINTEXT AsyncStorage (key ${key})`)
  try { await AsyncStorage.setItem(key, token) } catch {}
}

async function deleteTokenFor(id: string): Promise<void> {
  const key = SERVER_TOKEN_PREFIX + id
  try { await SecureStore.deleteItemAsync(key) } catch {}
  try { await AsyncStorage.removeItem(key) } catch {}
}

/** Sync the reactive atoms from storage. Cheap — call at boot and after mutations. */
export async function refreshServers(): Promise<SavedServer[]> {
  const list = await readServerList()
  servers.set(list)
  if (!activeServerId.get()) {
    try {
      const raw = await AsyncStorage.getItem(ACTIVE_SERVER_KEY)
      if (raw && list.some((s) => s.id === raw)) activeServerId.set(raw)
    } catch {}
  }
  return list
}

/** Add (or refresh) a paired computer and mark it the active one. */
async function upsertServer(c: ConnConfig): Promise<SavedServer> {
  const list = await readServerList()
  const now = Date.now()
  // The machine's identity is the TOKEN, not the address: many machines sit
  // behind one host (the official relay routes by token), so keying entries
  // by host+tls made scanning a second computer silently hijack the first
  // entry's token — one flip-flopping entry instead of two machines.
  // Re-scanning the SAME machine refreshes its entry; a different token on
  // the same address is a different machine and gets its own entry.
  const candidates = list.filter((s) => s.host === c.host && s.tls === c.tls)
  for (const srv of candidates) {
    const saved = await readTokenFor(srv.id)
    if (saved === c.token) {
      srv.lastUsedAt = now
      // C-05: a fresh explicit confirmation sticks (it is never un-confirmed
      // here — dropping TLS on re-pair, or forgetting the computer, resets it).
      if (c.plaintextConfirmed) srv.plaintextConfirmed = true
      await writeServerList(list)
      try { await AsyncStorage.setItem(ACTIVE_SERVER_KEY, srv.id) } catch {}
      activeServerId.set(srv.id)
      return srv
    }
  }
  let name = (c.name || c.host).trim() || c.host
  const taken = new Set(list.map((s) => s.name))
  if (taken.has(name)) {
    let i = 2
    while (taken.has(`${name} ${i}`)) i++
    name = `${name} ${i}`
  }
  const srv: SavedServer = {
    id: newServerId(), name, host: c.host, tls: c.tls, addedAt: now, lastUsedAt: now,
    ...(c.plaintextConfirmed ? { plaintextConfirmed: true } : {}),
  }
  list.push(srv)
  await writeTokenFor(srv.id, c.token)
  await writeServerList(list)
  try { await AsyncStorage.setItem(ACTIVE_SERVER_KEY, srv.id) } catch {}
  activeServerId.set(srv.id)
  return srv
}

/** Most recently used saved computer (new list first). */
export function mostRecentServer(list?: SavedServer[]): SavedServer | null {
  const sorted = (list ?? servers.get()).slice().sort((a, b) => b.lastUsedAt - a.lastUsedAt)
  return sorted[0] ?? null
}

/** Connect to a remembered computer. Switches the active connection. */
export async function switchToServer(id: string): Promise<void> {
  const list = await readServerList()
  const srv = list.find((s) => s.id === id)
  if (!srv) throw new Error('This computer is no longer saved.')
  const token = await readTokenFor(srv.id)
  if (!token) throw new Error('No saved token for this computer — pair again.')
  // C-05: only a remembered explicit confirmation lets a public plaintext
  // server redial; anything else is refused inside dial() with an
  // actionable message (re-add / re-confirm) instead of a silent dial.
  await connect({
    host: srv.host, token, tls: srv.tls,
    ...(srv.plaintextConfirmed ? { plaintextConfirmed: true } : {}),
  })
}

/** Remove one remembered computer. Forgets the active connection if it was ours. */
export async function removeServer(id: string): Promise<SavedServer[]> {
  const list = (await readServerList()).filter((s) => s.id !== id)
  await writeServerList(list)
  await deleteTokenFor(id)
  if (activeServerId.get() === id) {
    activeServerId.set(null)
    try { await AsyncStorage.removeItem(ACTIVE_SERVER_KEY) } catch {}
    await clearConfig()
  }
  return list
}

/**
 * Forget the computer we are currently connected to (others survive).
 * Returns the remaining list so the caller can auto-switch to another.
 */
export async function forgetActiveServer(): Promise<SavedServer[]> {
  const cfg = connConfig.get()
  const list = await readServerList()
  const id = activeServerId.get()
    ?? (cfg ? list.find((s) => s.host === cfg.host && s.tls === cfg.tls)?.id : undefined)
  if (id) return removeServer(id)
  await clearConfig()
  return refreshServers()
}

export async function loadSavedConfig(): Promise<ConnConfig | null> {
  try {
    // Migrate legacy plaintext bundle once
    const legacy = await AsyncStorage.getItem(LEGACY_KEY)
    if (legacy) {
      try {
        const c = JSON.parse(legacy) as ConnConfig
        if (c?.host && c?.token) {
          await saveConfig({ host: c.host, token: c.token, tls: !!c.tls })
          log('info', 'auth', 'migrated legacy connection to SecureStore')
        }
      } catch {}
      await AsyncStorage.removeItem(LEGACY_KEY)
    }
    const loaded = await readStored()
    if (loaded) {
      // C-05: the stored config keys carry no confirmation — adopt it from
      // the matching remembered server so a user-confirmed public plaintext
      // computer can resume at boot, and an unconfirmed one is refused by
      // dial() (visible error, user re-adds/confirms) instead of silently
      // dialing ws:// with the token in the URL.
      const remembered = await readServerList()
      if (remembered.some((s) => s.host === loaded.host && s.tls === loaded.tls && s.plaintextConfirmed)) {
        loaded.plaintextConfirmed = true
      }
      connConfig.set(loaded)
      // Seed the remembered-computers list from pre–multi-server installs.
      const list = await readServerList()
      if (!list.length || !list.some((s) => s.host === loaded.host && s.tls === loaded.tls)) {
        try { await upsertServer(loaded) } catch (err) { log('warn', 'auth', `server-list seed failed: ${String(err)}`) }
      }
      // Reconcile: the config we are about to boot into is by definition the
      // latest/active computer — never let the pointer drift from it.
      const fresh = await readServerList()
      const active = fresh.find((s) => s.host === loaded.host && s.tls === loaded.tls)
      if (active && activeServerId.get() !== active.id) {
        activeServerId.set(active.id)
        try { await AsyncStorage.setItem(ACTIVE_SERVER_KEY, active.id) } catch {}
      }
    }
    await refreshServers()
    return loaded
  } catch (err) {
    log('error', 'auth', `loadSavedConfig failed: ${String(err)}`)
    return null
  }
}

async function readStored(): Promise<ConnConfig | null> {
  const [host, tlsRaw] = await Promise.all([
    AsyncStorage.getItem(HOST_KEY),
    AsyncStorage.getItem(TLS_KEY),
  ])
  if (!host) return null
  let token: string | null = null
  if (await secureAvailable()) {
    token = await SecureStore.getItemAsync(TOKEN_KEY)
  } else {
    token = await AsyncStorage.getItem(TOKEN_KEY)
  }
  if (!token) return null
  return { host, token, tls: tlsRaw === '1' }
}

export async function saveConfig(c: ConnConfig) {
  const v = validateConfig(c)
  await AsyncStorage.setItem(HOST_KEY, v.host)
  await AsyncStorage.setItem(TLS_KEY, v.tls ? '1' : '0')
  if (await secureAvailable()) {
    await SecureStore.setItemAsync(TOKEN_KEY, v.token)
  } else {
    log('warn', 'auth', 'SecureStore unavailable (web?) — token in AsyncStorage')
    await AsyncStorage.setItem(TOKEN_KEY, v.token)
  }
  connConfig.set(v)
}

export async function clearConfig() {
  cancelReconnect()
  wantConnection = false
  lastConfig = null
  try { await AsyncStorage.multiRemove([HOST_KEY, TLS_KEY, TOKEN_KEY, LEGACY_KEY]) } catch {}
  try { await SecureStore.deleteItemAsync(TOKEN_KEY) } catch {}
  connConfig.set(null)
  gatewayError.set(null)
}

function ensureClient(): JsonRpcGatewayClient {
  if (client) return client
  const cli = new JsonRpcGatewayClient({
    socketFactory: (url: string) => {
      // pendingDialHeaders is set by dialSocket() right before connect() —
      // the factory runs synchronously inside it — and carries the token
      // headers for header-mode dials (null for legacy query dials).
      const headers = pendingDialHeaders
      return new RnWebSocketAdapter(url, undefined, headers ?? undefined) as unknown as WebSocket
    },
    connectTimeoutMs: 12_000,
    requestTimeoutMs: 120_000,
    onRequestHandlerError: (err, req) => log('error', 'gateway', `server request ${req.method} handler crashed: ${String(err)}`),
    onUnhandledRequest: (req) => log('warn', 'gateway', `no handler for server request ${req.method} (${req.id}) — answered -32601`),
    onSocketClose: (ev) => {
      // Returning false lets the client transition to 'closed'; we schedule reconnect below.
      void ev
    },
  })
  stopEvents?.()
  stopState?.()
  stopRequests?.()
  stopEvents = cli.onAny((e) => {
    dispatch(e)
  })
  stopRequests = cli.onRequest((req) => dispatchRequest(req))
  stopState = cli.onState((s) => {
    connectionState.set(s)
    if (s === 'closed' || s === 'error') {
      scheduleReconnect()
    }
    if (s === 'open') {
      // BUG-007: a live socket supersedes any pending reconnect timer. The
      // timer may have been armed off a supersede 'closed' blip (e.g. a
      // computer switch) for the PREVIOUS config — leaving it armed would
      // dial the stale machine seconds later, hijack the healthy socket and
      // re-point the active computer. Whatever config just opened is the
      // wanted one; its retry bookkeeping is reset below.
      wantLocalBoot = false
      cancelReconnect()
      reconnectAttempt.set(0)
      gatewayError.set(null)
    }
  })
  client = cli
  return cli
}

function cancelReconnect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  retryPending.set(false)
}

function scheduleReconnect() {
  if (!wantConnection || !lastConfig || manualClose) return
  if (reconnectTimer) return
  const attempt = reconnectAttempt.get() + 1
  reconnectAttempt.set(attempt)
  // BUG-070: ±30% jitter — a fixed schedule syncs with server restarts and
  // reconnect storms (every client retrying on the same second).
  const base = Math.min(1000 * 2 ** Math.min(attempt - 1, 5), 30_000)
  const delay = Math.min(Math.round(base * (0.7 + Math.random() * 0.6)), 30_000)
  log('warn', 'gateway', `socket closed — retry #${attempt} in ${Math.round(delay / 1000)}s`)
  retryPending.set(true)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    // The retry is now running, not pending: if this dial throws BEFORE
    // failOnce (e.g. the runtime reports a boot error), nothing re-arms a
    // timer — the veil must be free to show the terminal failure.
    retryPending.set(false)
    if (!wantConnection || manualClose || !lastConfig) return
    void retryNow().catch(() => {})
  }, delay)
}

export async function retryNow(): Promise<void> {
  cancelReconnect()
  manualClose = false
  const saved = lastConfig ?? connConfig.get() ?? (await loadSavedConfig())
  // Remote pairing is retired. A saved LAN/public gateway must never be
  // redialled by manual retry, foreground recovery, or the reconnect timer.
  if (!saved || !isLoopbackHost(saved.host)) {
    await connectThisPhone()
    return
  }
  lastConfig = saved
  await dial(saved, { isRetry: true })
}

// ---- push token re-advertisement ---------------------------------------------
// A token acquired MID-SESSION (the first-message ask, armPushOnFirstSend) is
// otherwise invisible to the machine until the NEXT dial: the socket is
// already open, so the dial's headers/query already ran without it. If the
// OEM freezes the process before a reconnect, the machine holds no token and
// every knock no-ops for the whole pocket session. Watching the token atom
// and re-dialing advertises it on the fresh dial (X-Hermes-Push-Token header,
// which the relay forwards as &push= on the request line it rebuilds for the
// home; legacy dials put &push= on the query directly) — the machine-side
// proxy captures it either way. Deduped per token value — connect() no-ops
// for the same URL and cleanly supersedes a different one (the header set or
// query makes it different).
let readvertiseStarted = false
let lastAdvertisedToken: string | null = null
function ensureTokenReadvertise(): void {
  if (readvertiseStarted) return
  readvertiseStarted = true
  try {
    // Same lazy require as wsUrl(): plain-node suites import this module, and
    // push.ts drags in expo/react-native modules that cannot load outside the
    // app runtime.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const push = require('./push') as typeof import('./push') | undefined
    push?.expoPushToken?.subscribe((tok) => {
      if (!tok || tok === lastAdvertisedToken) return
      lastAdvertisedToken = tok
      if (!wantConnection || !lastConfig) return // disconnected: the next dial advertises anyway
      void retryNow().catch(() => {})
    })
  } catch {}
}

async function dial(c: ConnConfig, opts?: { isRetry?: boolean; plaintextConfirmed?: boolean }): Promise<void> {
  ensureTokenReadvertise() // idempotent: arms the mid-session token re-advertise once
  const gen = ++connectGen
  // Embedded gateway: always use the LIVE token from the runtime. A stored
  // token can go stale (e.g. app uninstall regenerated the token file while
  // SecureStore kept the old pairing) — that presented as "must forget and
  // re-pair after reinstall".
  if (isPrivateHost(c.host)) {
    const gw = await getEmbeddedGateway().catch(() => null)
    if (gen !== connectGen || manualClose) return
    if (gw?.token) c = { ...c, token: gw.token }
    // Same discipline for the Moch gateway's dial target (docs/RUST-GATEWAY.md
    // §7): the LIVE value replaces whatever an earlier dial left on the
    // config — set while the gateway is ready, REMOVED when the runtime is
    // older than the gateway or it is not ready, so the socket falls back to
    // Hermes' port. This runs on every dial (boot connect and each reconnect).
    c = withWsHost(c, mochWsHost(gw))
    if (gw !== null) wantLocalBoot = true
    // Wait out the runtime boot (first launch extracts assets for tens of
    // seconds) instead of burning reconnect attempts; surface a runtime boot
    // failure as the connection error so the UI names the real cause.
    dialWaitDepth++
    try {
      const readyGw = await waitForEmbeddedReady({
        timeoutMs: 75_000,
        pollMs: 1_000,
        foregroundGraceMs: 15_000,
        shouldAbort: () => gen !== connectGen || manualClose,
      })
      if (gen !== connectGen || manualClose) return
      if (readyGw) {
        // Token and dial target from the same reading, taken after the wait.
        c = withWsHost({ ...c, token: readyGw.token }, readyGw.wsHost)
      } else {
        const latest = await getEmbeddedGateway().catch(() => null)
        if (latest !== null && !latest.ready) {
          // A recorded boot failure names its cause; without one the runtime is
          // genuinely still starting. Say which, and keep it on gatewayError so
          // the chat banner shows it rather than a permanent "Starting…".
          const cause = latest.error ? String(latest.error).slice(0, 400) : ''
          const msg = cause
            ? `The on-phone agent failed to start: ${cause}`
            : 'The on-phone agent is still starting — try again in a moment.'
          gatewayError.set(`127.0.0.1 — ${msg}`)
          throw new Error(msg)
        }
      }
    } finally {
      dialWaitDepth = Math.max(0, dialWaitDepth - 1)
    }
  }
  const v = validateConfig(c)
  // C-05 (#95): a plaintext dial to a PUBLIC host is never silent — the
  // token rides the dial URL, so ws:// hands it to every network hop. Only
  // a config the user explicitly confirmed (the retired pairing dialog,
  // remembered per-server) may do it. Private hosts (loopback embedded
  // runtime, LAN pairing) are the documented plaintext flow: unaffected.
  // Refusal happens BEFORE any state/persistence so no reconnect timer is
  // ever armed against a refused config, and surfaces through the normal
  // error machinery (boot veil / chat offline banner + gatewayError).
  if (!v.tls && !isPrivateHost(v.host) && !v.plaintextConfirmed && !opts?.plaintextConfirmed) {
    const msg = 'unencrypted connection to a public host — confirm it in the pairing dialog or pair over TLS'
    log('warn', 'gateway', `refusing plaintext dial ${redactedUrl(v)} — no explicit user confirmation`)
    if (connectionState.get() !== 'open') connectionState.set('error')
    gatewayError.set(`${redactedUrl(v)} — ${msg}`)
    throw new Error(`Refusing ${msg}`)
  }
  // BUG-001: remember the validated config HERE, not only in retryNow —
  // scheduleReconnect bails on `!lastConfig`, so a socket drop that happened
  // before any manual retry/foreground cycle never armed a retry at all and
  // the app sat on the connection veil until the user tapped. Clearing stays
  // in clearConfig ("forget this computer"); explicit disconnects keep the
  // config (manualClose guards the timer) so Retry can dial straight back.
  lastConfig = v
  wantConnection = true
  manualClose = false
  gatewayError.set(null)
  connectionState.set('connecting')
  // The config is validated — the identity point. Runs before the handshake
  // AND before the persist chain below, so a backend switch re-scopes the
  // caches before anything reads them.
  for (const hook of dialHooks) {
    try { await hook(v) } catch (err) { log('warn', 'gateway', `dial hook failed: ${String(err)}`) }
  }
  // Persistence runs CONCURRENTLY with the dial, not before it: the writes
  // are pure side effects for the handshake (the token rides the dial —
  // upgrade headers, or the legacy query on fallback; the connect path below
  // reads none of what they write), so the reconnect tap starts the WebSocket
  // immediately. The computer is still remembered even while unreachable,
  // exactly as before — a saveConfig failure skips the upsert just like the
  // old early-abort did. Each dial awaits its tail on the exits callers
  // observe (throw / happy end); superseded early-returns skip the await
  // because whatever dial superseded us awaits a chain that already contains
  // our writes.
  const persist = (persistChain = persistChain.then(async () => {
    await saveConfig(v)
    // Remember this computer (even if it's unreachable right now — it should
    // still show up in the saved list once the phone can reach it again).
    try { await upsertServer(v) } catch (err) { log('warn', 'auth', `remember computer failed: ${String(err)}`) }
  }).catch((err) => { log('warn', 'auth', `save connection failed: ${String(err)}`) }))

  if (!v.tls && !isPrivateHost(v.host)) {
    // Unreachable unless the confirmation flag was set — kept as a
    // log-only tripwire in case a future caller bypasses the gate above.
    log('warn', 'gateway', 'plain ws:// to non-local host — token travels unencrypted')
  }

  const cli = ensureClient()
  log('info', 'gateway', `connecting ${redactedUrl(v)}${opts?.isRetry ? ' (retry)' : ''}`)

  let ready = false
  const stopReady = cli.onAny((e) => {
    if (e.type === 'gateway.ready') ready = true
  })
  /** Shared failure exit of both dial attempts — the original error path:
   *  superseded dials return quietly, everything else surfaces + reconnects. */
  const failOnce = async (err: unknown): Promise<'superseded'> => {
    stopReady()
    if (gen !== connectGen) return 'superseded'
    connectionState.set('error')
    const msg = err instanceof Error ? err.message : 'Connection failed'
    gatewayError.set(`${redactedUrl(v)} — ${msg}`)
    log('error', 'gateway', `connect failed: ${msg}`)
    scheduleReconnect()
    await persist
    throw err
  }
  const connectOnce = async (transport: DialTransport): Promise<void> => {
    pendingDialHeaders = transport === 'headers' ? dialHeaders(v) : null
    try {
      await cli.connect(wsUrl(v, transport))
    } finally {
      pendingDialHeaders = null
    }
    lastDialTransport = transport
    log('info', 'gateway', `socket up via ${transport === 'headers' ? 'header auth (token off the URL)' : 'legacy ?token= query'}`)
  }
  try {
    await connectOnce(headerDial ? 'headers' : 'query')
  } catch (err) {
    // Header-auth refused before open: the peer only understands the legacy
    // ?token= query (direct-to-gateway homes; old self-hosted relays). One
    // retry, then the failure surfaces as usual.
    if (headerDial && gen === connectGen && isHandshakeRefusal(err)) {
      log('warn', 'gateway', 'header-auth dial refused before open — retrying once with legacy ?token= query')
      try {
        await connectOnce('query')
      } catch (err2) {
        if (await failOnce(err2) === 'superseded') return
      }
    } else if (await failOnce(err) === 'superseded') {
      return
    }
  }
  if (gen !== connectGen) { stopReady(); return }

  // Wait briefly for gateway.ready; do NOT declare open-false-positive —
  // the socket-level client already set state to 'open'. If ready never
  // arrives we stay connected but warn (auth failures surface as RPC errors).
  await new Promise<void>((resolve) => {
    if (ready) return resolve()
    const t = setTimeout(resolve, 3000)
    const stop = cli.onAny((e) => {
      if (e.type === 'gateway.ready') { clearTimeout(t); stop(); resolve() }
    })
    setTimeout(() => { try { stop() } catch {} }, 3500)
  })
  stopReady()
  if (gen !== connectGen) return
  reconnectAttempt.set(0)
  connectionState.set('open')
  everConnected.set(true)
  log('info', 'gateway', `connected ${redactedUrl(v)}${ready ? '' : ' (no gateway.ready yet)'}`)
  await persist
}

export async function connect(c: ConnConfig, opts?: { plaintextConfirmed?: boolean }): Promise<void> {
  cancelReconnect()
  manualClose = false
  // C-05: the confirmation may ride the config (persisted per-server by
  // upsertServer) or the explicit opts (one-shot); dial() enforces it.
  await dial(c, opts)
}

/**
 * Local-only boot (2026-11-15): the phone app no longer pairs to computers.
 * Wait for the embedded runtime's loopback gateway and dial it. Chaquopy's
 * first boot extracts CPython + the vendored tree, so this polls instead of
 * assuming the gateway is up on the first frame; the caller renders a
 * "Starting your agent" surface meanwhile.
 */
export function connectThisPhone(opts?: { timeoutMs?: number; pollMs?: number }): Promise<void> {
  if (phoneConnectInFlight) return phoneConnectInFlight
  const timeoutMs = opts?.timeoutMs ?? 180_000
  // 250ms, not 1s: the gate is a single cheap bridge call, and this is the
  // difference between the UI going live on the first ready tick or up to a
  // second later. Return users don't see this wait anymore (index.tsx
  // routes straight to chat), so this is for the first-run wizard.
  const pollMs = opts?.pollMs ?? 250
  manualClose = false
  wantLocalBoot = true
  const t0 = Date.now()
  const run = (async () => {
    embeddedBootPending.set(true)
    let gw: Awaited<ReturnType<typeof waitForEmbeddedReady>> = null
    try {
      gw = await waitForEmbeddedReady({
        timeoutMs,
        pollMs,
        foregroundGraceMs: 15_000,
        shouldAbort: () => manualClose,
      })
    } finally {
      embeddedBootPending.set(false)
    }
    if (manualClose) return
    if (!gw) {
      throw new Error('The on-phone agent is still starting — try again in a moment.')
    }
    log('info', 'gateway', `embedded runtime ready in ${Date.now() - t0}ms`)
    await connect({ host: `127.0.0.1:${gw.port}`, token: gw.token, tls: false, name: 'This phone' })
  })()
  const p = run.finally(() => {
    if (phoneConnectInFlight === p) phoneConnectInFlight = null
  })
  phoneConnectInFlight = p
  return p
}


export function disconnect() {
  manualClose = true
  wantConnection = false
  wantLocalBoot = false
  phoneConnectInFlight = null
  wakeEmbeddedPolls()
  cancelReconnect()
  // A user-initiated Cancel starts the next attempt from a clean slate: a
  // leftover count would otherwise turn the NEXT boot's first (normal)
  // refusal into the red failure screen.
  reconnectAttempt.set(0)
  connectGen++
  try { client?.close() } catch {}
  connectionState.set('idle')
}

/** Foreground resume — retry immediately if we were supposed to be connected. */
let foregroundProbeInFlight = false
export function onForeground() {
  wakeEmbeddedPolls()
  const action = decideForegroundAction({
    manualClose,
    wantConnection,
    wantLocalBoot,
    connectionState: connectionState.get(),
    bootConnectInFlight: !!phoneConnectInFlight,
    dialWaitInFlight: dialWaitDepth > 0,
  })
  if (action === 'none') return
  if (action === 'resume-boot') {
    log('info', 'gateway', 'foreground resume — resuming embedded boot connect')
    void connectThisPhone().catch(() => {})
    return
  }
  if (action === 'retry-dial') {
    log('info', 'gateway', 'foreground resume — retrying')
    void retryNow().catch(() => {})
    return
  }
  // The state LOOKS open, but Android froze the process in the background and
  // the socket is usually half-dead by the time the user returns. Probe it
  // right now: waiting for the heartbeat cycle to notice costs up to 45s of
  // "reconnecting" on the next thing the user touches.
  if (foregroundProbeInFlight || !client) return
  const cli = client
  foregroundProbeInFlight = true
  cli
    .request('gateway.ping', {}, 2500)
    .catch(() => {
      if (connectionState.get() === 'open') {
        log('info', 'gateway', 'foreground probe found a dead socket — rebuilding')
        // BUG-009: tear the half-open generation down BEFORE redialing. A
        // dead socket still reports readyState OPEN with an unchanged URL,
        // so the protocol gateway's same-URL idempotence guard would no-op
        // the rebuild and the app would sit 'open' on a corpse — sends
        // hanging for the full request timeout — until a heartbeat (only if
        // the server negotiated one) happened to notice.
        cli.invalidate('foreground probe found a dead socket')
        void retryNow().catch(() => {})
      }
    })
    .finally(() => { foregroundProbeInFlight = false })
}

export function getClient(): JsonRpcGatewayClient | null { return client }

export async function rpc<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
  if (!client) throw new Error('Not connected')
  if (timeoutMs !== undefined) return client.request<T>(method, params, timeoutMs)
  return client.request<T>(method, params)
}
