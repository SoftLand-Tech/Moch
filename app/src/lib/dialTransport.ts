/**
 * Pure dial-transport helpers (C-02 header-auth dials + legacy query dials).
 *
 * Extracted from gateway.ts so scripts/ can exercise them in plain node —
 * gateway.ts itself pulls AsyncStorage / expo-secure-store / react-native in
 * at module scope and cannot load outside the app runtime (same rule as
 * transportGate.ts). Everything here is a pure function of its inputs: no
 * module state, no storage, no platform. gateway.ts keeps the per-process
 * salt and the lazy push-token read, and calls in with both.
 */

import { isLoopbackHost, normalizeHost } from './transportGate'

/** Structural slice of gateway's ConnConfig that the dial builders read. */
export interface DialTarget {
  host: string
  token: string
  tls: boolean
  /**
   * WebSocket dial target when it differs from `host`: the in-process Moch
   * gateway (docs/RUST-GATEWAY.md §7), a transparent proxy in front of
   * Hermes' socket. `host` keeps every other meaning it has — REST calls
   * (http.ts), the saved-server list and the backend fingerprint all key on
   * it — so `wsHost` must NEVER stand in for `host` there, and is never
   * persisted: dial() re-derives it from the live runtime info on every
   * dial. Absent means "dial `host`" — today's behavior, and the fallback
   * for an older runtime or a gateway that is not ready.
   */
  wsHost?: string
}

export type DialTransport = 'headers' | 'query'

/** Tiny FNV-1a — this is a change-detector, not a crypto hash. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/**
 * Build the WebSocket dial URL.
 *
 * 'headers' carries the session/push tokens in X-Hermes-Session-Token /
 * X-Hermes-Push-Token upgrade headers (they never appear in a URL, so no
 * proxy access log or browser history sees them); the relay routes
 * header-auth phones and rewrites the FORWARDED request line for the home.
 * A short salted fingerprint of the push token rides the query instead of
 * the token itself: the client no-ops a redial to the SAME URL while its
 * socket is open, and the fingerprint changes exactly when the push token
 * does — which is what the push re-advertise path relies on.
 * 'query' is the legacy ?token=&push= form every older peer understands —
 * kept as the fallback dial() retries once on refusal.
 */
export function buildDialUrl(c: DialTarget, mode: DialTransport, pushToken: string | null, pushfpSalt: string): string {
  // wsHost (the Moch gateway) is the dial target ONLY — never an identity
  // host. Nothing else about the URL depends on it.
  const base = `${c.tls ? 'wss' : 'ws'}://${c.wsHost ?? c.host}/api/ws`
  if (mode === 'headers') {
    if (!pushToken) return base // token/push ride the upgrade headers — see buildDialHeaders()
    return `${base}?pushfp=${fnv1a(pushfpSalt + pushToken)}`
  }
  // Legacy: token on the query, so the backend can knock while the socket is
  // down. Direct gateway connections and pre-header relays still need this.
  let u = `${base}?token=${encodeURIComponent(c.token)}`
  if (pushToken) u += `&push=${encodeURIComponent(pushToken)}`
  return u
}

/**
 * Upgrade-request headers for a header-mode dial: the session token always,
 * the Expo push token when the app holds one (the relay forwards it onto the
 * request line it rebuilds for the home, so the push watcher keeps working).
 */
export function buildDialHeaders(c: DialTarget, pushToken: string | null): Record<string, string> {
  const h: Record<string, string> = { 'X-Hermes-Session-Token': c.token }
  if (pushToken) h['X-Hermes-Push-Token'] = pushToken
  return h
}

/**
 * Auth-shaped dial failure: the peer answered/refused the upgrade (error or
 * close BEFORE open) rather than us timing out — exactly the shape a
 * direct-to-gateway home or an old relay produces for a header-auth dial.
 * Timeouts are deliberately excluded: a second attempt would only double the
 * wait.
 */
export function isHandshakeRefusal(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /closed during handshake|error before open/i.test(msg)
}

/** Scrubbed URL safe for logs/UI — never prints the token. Follows the dial
 *  (`wsHost ?? host`), so a log line names the socket that was actually
 *  opened. */
export function redactedUrl(c: { host: string; tls: boolean; wsHost?: string }): string {
  return `${c.tls ? 'wss' : 'ws'}://${c.wsHost ?? c.host}/api/ws?token=***`
}

/**
 * The Moch gateway's dial host for an embedded-runtime dial, or `undefined`
 * when the app must dial Hermes' own socket instead (today's behavior — the
 * fallback). The fields arrive untyped over the native bridge and an older
 * build reports none of them, so each value is checked, not trusted: only
 * `mochReady === true` AND an integer `mochPort` from 1 to 65535 yield
 * `'127.0.0.1:<mochPort>'`. The host part is not taken from the info — the
 * gateway binds loopback only. The result is a DIAL target (see
 * DialTarget.wsHost): never an identity host, never persisted.
 */
export function mochWsHost(gw: { mochPort?: unknown; mochReady?: unknown } | null | undefined): string | undefined {
  if (!gw || gw.mochReady !== true) return undefined
  const port = gw.mochPort
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return `127.0.0.1:${port}`
}

/**
 * Copy of `c` carrying `wsHost`, or carrying no `wsHost` property at all
 * when `wsHost` is `undefined`. dial() applies this on EVERY dial with the
 * live mochWsHost() value, so a `wsHost` left on the config by an earlier
 * dial is replaced while the gateway is up and removed when it is not — a
 * stale target would keep the reconnect loop dialing a dead port instead of
 * falling back. Never mutates `c`: callers keep the object they passed in.
 */
export function withWsHost<T extends { wsHost?: string }>(c: T, wsHost: string | undefined): T {
  const out = { ...c }
  if (wsHost === undefined) delete out.wsHost
  else out.wsHost = wsHost
  return out
}

/**
 * Keep `wsHost` only when it names a loopback host with a real port, and
 * return it in normalized form — the one place the Moch gateway is ever
 * allowed to be reached (it binds `127.0.0.1` only). This is validateConfig's
 * gate: a value from anywhere else is dropped, which means "dial `host`".
 * Without it a `wsHost` could point the app's socket — token and all — at
 * some other machine while everything else still treats the connection as
 * `host`. The port check matters because isLoopbackHost only looks for
 * digits: `127.0.0.1:70000` passes it but is not a URL a socket can dial,
 * and the app would fail instead of falling back. A bare host without a port
 * is dropped for the same reason: mochWsHost always builds one.
 */
export function sanitizeWsHost(wsHost: string | undefined): string | undefined {
  if (wsHost === undefined) return undefined
  let host: string
  try { host = normalizeHost(wsHost) } catch { return undefined }
  if (!isLoopbackHost(host)) return undefined
  const port = Number(host.slice(host.lastIndexOf(':') + 1).replace(/\]$/, ''))
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? host : undefined
}

export type ForegroundAction = 'none' | 'resume-boot' | 'retry-dial' | 'probe-open'

/**
 * Decide what `onForeground()` should do when the app returns to `'active'`.
 * Pure so the boot-backgrounded and half-open-socket branches stay pinned in
 * `test-gateway-logic.ts`.
 */
export function decideForegroundAction(params: {
  manualClose: boolean
  wantConnection: boolean
  wantLocalBoot: boolean
  connectionState: 'idle' | 'connecting' | 'open' | 'closed' | 'error'
  bootConnectInFlight: boolean
  dialWaitInFlight?: boolean
}): ForegroundAction {
  if (params.manualClose) return 'none'
  if (!params.wantConnection) {
    if (params.wantLocalBoot && params.connectionState !== 'open' && !params.bootConnectInFlight) {
      return 'resume-boot'
    }
    return 'none'
  }
  if (params.connectionState === 'connecting') {
    return params.dialWaitInFlight ? 'retry-dial' : 'none'
  }
  if (params.connectionState !== 'open') return 'retry-dial'
  return 'probe-open'
}
