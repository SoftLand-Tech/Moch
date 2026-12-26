/**
 * MCP connector management — the phone-side of the gateway's `mcp.*` RPCs.
 *
 * Hermes exposes the full connector lifecycle over JSON-RPC (mirrors of the
 * `hermes mcp` CLI and the dashboard REST surface): `mcp.catalog` (curated
 * one-tap installs), `mcp.servers.list` (config summary), `mcp.servers.status`
 * (cached runtime state — never connects), `mcp.servers.add` /
 * `set_api_key` / `test` / `remove`, and `reload.mcp` to push a config change
 * into the running agent. Secrets never travel back: list summaries carry env
 * KEY NAMES only, and API keys are written straight into the machine's .env
 * via `set_api_key`.
 */
import { atom, computed } from 'nanostores'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { isConnected, rpc } from './gateway'
import { apiFetch } from './http'
import {
  JsonRpcGatewayClient,
  JsonRpcGatewayError,
  JSON_RPC_METHOD_NOT_FOUND,
} from '../protocol/json-rpc-gateway'
import { RnWebSocketAdapter } from '../protocol/rn-socket'
import { hermesEnsure, startHermesGateway, getEmbeddedGateway, stopHermesGateway } from './mochiRuntime'
import { provisionMochRuntime, thinkerAtom } from './thinker'
import { restartOpencodeServer } from './opencodeClient'
import { BUNDLED_MCP_CATALOG } from './mcpCatalogBundled'
import {
  collectInstalledMcpNames,
  installMissingServersOnce,
  type McpPackId,
  type PackInstallResult,
} from './mcpPacks'
import { log } from './log'

/** One configured server — `mcp.servers.list`'s summary (no secret values). */
export interface McpServer {
  name: string
  transport: 'http' | 'stdio' | 'unknown'
  url?: string | null
  command?: string | null
  args?: string[]
  /** Env KEY NAMES only — values live in the machine's .env. */
  env?: string[]
  /** 'oauth' | 'header' | null — how the server authenticates. */
  auth?: string | null
  /** null unless auth==='oauth': false means it still needs `hermes mcp login`. */
  oauth_tokens_present?: boolean | null
  enabled?: boolean
  /** Configured tool allowlist, when the server pins one. */
  tools?: string[] | null
}

/** Cached runtime state — `mcp.servers.status` (never connects/probes). */
export interface McpRuntime {
  name: string
  /** Tool count exposed by the live (or lazily registered) server. */
  tools?: number
  connected?: boolean
  disabled?: boolean
  /** connected | disabled | connecting | failed | lazy | configured */
  status?: string
  error?: string
}

/** A curated catalog entry — dashboard `/api/mcp/catalog` (falls back to the RPC). */
export interface McpCatalogEntry {
  name: string
  description: string
  installed: boolean
  enabled: boolean
  /** Env keys the server needs before it can work (API keys etc.). */
  requires: string[]
  transport: string
  /** Transport details — non-git entries install as a plain config via these. */
  url?: string | null
  command?: string | null
  args?: string[]
  /** True when the entry needs a git bootstrap (installed as a background action). */
  needsInstall?: boolean
}

/** `mcp.servers.test` outcome — a real connect + tools/list, so it's slow. */
export interface McpTestResult {
  ok: boolean
  error?: string
  tools: { name: string; description?: string }[]
  prompts?: number
  resources?: number
  oauth_needed?: boolean
  oauth_tokens_present?: boolean | null
}

export const mcpServers = atom<McpServer[]>([])
export const mcpRuntime = atom<Record<string, McpRuntime>>({})
// First paint is instant: the bundled catalog is the default until the live
// gateway catalog (which carries installed/enabled flags) replaces it.
export const mcpCatalog = atom<McpCatalogEntry[]>(BUNDLED_MCP_CATALOG)
/**
 * Last `mcp.servers.list` failure message (non-`-32601`), so the screen can
 * show an error banner with Retry instead of a silent empty list.
 */
export const mcpListError = atom<string | null>(null)
/**
 * True once the gateway answered -32601 for an mcp.* call — the connected
 * hermes predates the connector RPCs, so the screen shows an upgrade hint
 * instead of a bare error.
 */
export const mcpUnsupported = atom(false)
export const mcpLoading = atom(false)
export const catalogLoading = atom(false)
/**
 * True once BOTH the live server list and the live catalog have answered at
 * least once for the current connector channel. Pack/research actions are
 * gated on this: acting on cached atoms before the live load can re-install
 * already-installed servers, re-enable disabled ones, or overwrite custom
 * headers. Recomputed on every (re)connect — see connectorsOnline listeners.
 */
export const mcpLiveReady = atom(false)

/**
 * Connectors backend reachability, independent of the chat transport.
 *
 * In Moch (Hermes) thinker mode this mirrors the normal gateway connection.
 * In OpenCode mode the app stays off the Hermes chat socket, but the
 * Connectors screen opens a dedicated private JSON-RPC channel to the
 * embedded gateway (starting/provisioning the Moch runtime on demand) so the
 * same shared MCP hub + catalog UI works for every thinker.
 */
export const connectorChannelOnline = atom(false)
export const connectorConnecting = atom(false)
export const connectorsOnline = computed(
  [isConnected, connectorChannelOnline, thinkerAtom],
  (gatewayOnline, connectorOnline, thinker) =>
    thinker === 'opencode' ? connectorOnline : gatewayOnline,
)

let connectorClient: JsonRpcGatewayClient | null = null
let connectorConfig: { host: string; token: string } | null = null
let connectorConnectPromise: Promise<void> | null = null
/** Bumped on close/release so an in-flight connect attempt cannot resurrect the
 *  channel or leave the Hermes gateway running after the screen blurred. */
let connectorGen = 0

// ── Disk snapshot (instant Connectors on cold open / OpenCode mode) ────────
// The bundled catalog paints Browse immediately; the last live servers +
// catalog snapshot paints Yours before the dedicated gateway starts.
const MCP_CACHE_KEY = 'hermes.mcp.cache.v1'
let mcpCacheHydrated = false
let mcpServersLiveLoaded = false
let mcpCatalogLiveLoaded = false
let mcpCacheSaveTimer: ReturnType<typeof setTimeout> | null = null

/** Recompute the live-ready atom from the two one-shot live-load flags. */
function updateLiveReady(): void {
  mcpLiveReady.set(mcpServersLiveLoaded && mcpCatalogLiveLoaded)
}

// A (re)connect starts a fresh live channel: the previous process may have
// changed config out from under us, so cached atoms are no longer "live"
// until both lists answer again. This closes the cold-start / OpenCode
// channel race where a tap acted on the disk snapshot (or an empty catalog).
connectorsOnline.listen((online) => {
  if (!online) {
    mcpServersLiveLoaded = false
    mcpCatalogLiveLoaded = false
    mcpLiveReady.set(false)
  }
})

function scheduleMcpCacheSave(): void {
  if (mcpCacheSaveTimer) clearTimeout(mcpCacheSaveTimer)
  mcpCacheSaveTimer = setTimeout(() => {
    mcpCacheSaveTimer = null
    void AsyncStorage.setItem(
      MCP_CACHE_KEY,
      JSON.stringify({
        servers: mcpServers.get(),
        catalog: mcpCatalog.get(),
        savedAt: Date.now(),
      }),
    ).catch(() => {})
  }, 400)
}

/** Hydrate the last live MCP list snapshot, once per app run. Never blocks or
 *  throws; live gateway loads overwrite only what they actually fetched. */
export async function initMcpCache(): Promise<void> {
  if (mcpCacheHydrated) return
  mcpCacheHydrated = true
  try {
    const raw = await AsyncStorage.getItem(MCP_CACHE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as {
      servers?: McpServer[]
      catalog?: McpCatalogEntry[]
    } | null
    if (!parsed) return
    if (!mcpServersLiveLoaded && Array.isArray(parsed.servers) && parsed.servers.length) {
      mcpServers.set(parsed.servers.filter((s) => s && typeof s.name === 'string'))
    }
    if (!mcpCatalogLiveLoaded && Array.isArray(parsed.catalog) && parsed.catalog.length) {
      mcpCatalog.set(parsed.catalog.filter((e) => e && typeof e.name === 'string'))
    }
  } catch (err) {
    log('info', 'mcp', `cache hydrate failed: ${String(err)}`)
  }
}

function closeConnectorChannel(): void {
  connectorGen++
  connectorChannelOnline.set(false)
  connectorConnecting.set(false)
  connectorConfig = null
  connectorConnectPromise = null
  try { connectorClient?.close() } catch {}
  connectorClient = null
}

// Switching thinkers always tears down any dedicated connector socket; the
// next Connectors visit in OpenCode mode opens a fresh one, and Moch mode
// uses the regular gateway connection instead.
thinkerAtom.listen(() => {
  closeConnectorChannel()
})

/** Ensure the embedded connectors backend is up and connected in OpenCode mode. */
export async function connectConnectorsBackend(): Promise<void> {
  if (thinkerAtom.get() !== 'opencode') return
  if (connectorClient?.connectionState === 'open' && connectorConfig) {
    connectorChannelOnline.set(true)
    return
  }
  if (connectorConnectPromise) return connectorConnectPromise
  const gen = connectorGen
  const stale = () => gen !== connectorGen || thinkerAtom.get() !== 'opencode'
  const run = (async () => {
    connectorConnecting.set(true)
    try {
      let gw = await getEmbeddedGateway().catch(() => null)
      if (stale()) return
      const gwStarting = !!(gw && gw.running && !gw.error)
      if (!(gw && gw.running && gw.ready && gw.port && gw.token) && !gwStarting) {
        // Fast path: the native Rust readiness check inspects the guest venv
        // on the host without spawning proot. When it is already provisioned
        // we only start the gateway; only a truly missing/broken venv falls
        // back to the visible JS provisioning script.
        const fast = await hermesEnsure().catch(() => null)
        if (stale()) {
          void stopHermesGateway().catch(() => {})
          return
        }
        if (fast?.ok) {
          const started = await startHermesGateway().catch(() => false)
          if (stale()) {
            void stopHermesGateway().catch(() => {})
            return
          }
          if (!started) throw new Error('Could not start the connectors service on this phone.')
        } else {
          const ensured = await provisionMochRuntime()
          if (stale()) {
            // The user left Connectors while provisioning was in flight — do not
            // leave the shared Hermes gateway competing with OpenCode.
            void stopHermesGateway().catch(() => {})
            return
          }
          if (!ensured.ok) {
            throw new Error((ensured.stderr || ensured.stdout || 'Could not start connectors without the Moch runtime.').trim())
          }
        }
      }
      const deadline = Date.now() + 150_000
      while (Date.now() < deadline) {
        if (stale()) return
        gw = await getEmbeddedGateway().catch(() => null)
        if (gw?.error && !gw.running) throw new Error(String(gw.error).slice(0, 400))
        if (gw?.running && gw.ready && gw.port && gw.token) break
        await new Promise<void>((resolve) => setTimeout(resolve, 250))
      }
      if (stale()) return
      if (!(gw && gw.running && gw.ready && gw.port && gw.token)) {
        throw new Error('The connector service is still starting — try again in a moment.')
      }
      if (!connectorClient) {
        connectorClient = new JsonRpcGatewayClient({
          socketFactory: (url) => new RnWebSocketAdapter(url) as unknown as WebSocket,
          connectTimeoutMs: 12_000,
          requestTimeoutMs: 120_000,
          replay: false,
        })
        connectorClient.onState((state) => {
          if (gen === connectorGen && thinkerAtom.get() === 'opencode') {
            connectorChannelOnline.set(state === 'open')
          }
        })
      }
      const wsUrl = `ws://127.0.0.1:${gw.port}/api/ws?token=${encodeURIComponent(gw.token)}`
      await connectorClient.connect(wsUrl)
      if (stale()) {
        closeConnectorChannel()
        return
      }
      connectorConfig = { host: `127.0.0.1:${gw.port}`, token: gw.token }
      connectorChannelOnline.set(true)
    } catch (err) {
      if (stale()) return
      connectorChannelOnline.set(false)
      throw err
    } finally {
      if (gen === connectorGen) connectorConnecting.set(false)
    }
  })()
  let flight: Promise<void>
  flight = run.finally(() => {
    if (connectorConnectPromise === flight) connectorConnectPromise = null
  })
  connectorConnectPromise = flight
  return flight
}

async function mcpRpc<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs?: number,
): Promise<T> {
  if (thinkerAtom.get() !== 'opencode') {
    return timeoutMs !== undefined ? rpc<T>(method, params, timeoutMs) : rpc<T>(method, params)
  }
  if (connectorClient?.connectionState !== 'open') await connectConnectorsBackend()
  const cli = connectorClient
  if (!cli) throw new Error('Not connected')
  return timeoutMs !== undefined
    ? cli.request<T>(method, params, timeoutMs)
    : cli.request<T>(method, params)
}

async function mcpApiFetch<T>(
  path: string,
  opts?: { method?: string; body?: unknown; timeoutMs?: number },
): Promise<T> {
  if (thinkerAtom.get() !== 'opencode') return apiFetch<T>(path, opts)
  if (connectorClient?.connectionState !== 'open') await connectConnectorsBackend()
  const cfg = connectorConfig
  if (!cfg) throw new Error('Not connected')
  const timeoutMs = opts?.timeoutMs ?? 30_000
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`http://${cfg.host}${path}`, {
      method: opts?.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Hermes-Session-Token': cfg.token,
      },
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 300) || res.statusText}`)
    }
    return (await res.json()) as T
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s: ${path}`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

function isMethodNotFound(err: unknown): boolean {
  return err instanceof JsonRpcGatewayError && err.code === JSON_RPC_METHOD_NOT_FOUND
}

/** Config + runtime snapshot in one pass; merges status rows by name. */
export async function loadMcpServers(): Promise<void> {
  if (!connectorsOnline.get()) return
  mcpLoading.set(true)
  try {
    const [list, status] = await Promise.all([
      mcpRpc<{ servers?: McpServer[] }>('mcp.servers.list', {}),
      mcpRpc<{ servers?: McpRuntime[] }>('mcp.servers.status', {}).catch(() => ({ servers: [] })),
    ])
    const servers = list?.servers ?? []
    const runtime: Record<string, McpRuntime> = {}
    for (const row of status?.servers ?? []) runtime[row.name] = row
    mcpServers.set(servers)
    mcpRuntime.set(runtime)
    mcpUnsupported.set(false)
    mcpListError.set(null)
    mcpServersLiveLoaded = true
    updateLiveReady()
    scheduleMcpCacheSave()
  } catch (err) {
    if (isMethodNotFound(err)) {
      mcpUnsupported.set(true)
      mcpServers.set([])
      mcpListError.set(null)
    } else {
      log('warn', 'mcp', `mcp.servers.list failed: ${String(err)}`)
      mcpListError.set(err instanceof Error ? err.message : String(err))
    }
  } finally {
    mcpLoading.set(false)
  }
}

/**
 * Runtime-only refresh — one `mcp.servers.status` RPC (cached state, never a
 * probe), so a mounted screen can poll it cheaply to keep statuses live.
 */
export async function refreshMcpRuntime(): Promise<void> {
  if (!connectorsOnline.get()) return
  try {
    const status = await mcpRpc<{ servers?: McpRuntime[] }>('mcp.servers.status', {})
    const runtime: Record<string, McpRuntime> = {}
    for (const row of status?.servers ?? []) runtime[row.name] = row
    mcpRuntime.set(runtime)
  } catch (err) {
    log('warn', 'mcp', `mcp.servers.status failed: ${String(err)}`)
  }
}

/** Curated catalog — installed flags refresh with it. */
export async function loadMcpCatalog(): Promise<void> {
  if (!connectorsOnline.get()) return
  catalogLoading.set(true)
  try {
    mcpCatalog.set(await fetchCatalog())
    mcpUnsupported.set(false)
    mcpCatalogLiveLoaded = true
    updateLiveReady()
    scheduleMcpCacheSave()
  } catch (err) {
    if (isMethodNotFound(err)) mcpUnsupported.set(true)
    else log('warn', 'mcp', `catalog load failed: ${String(err)}`)
  } finally {
    catalogLoading.set(false)
  }
}

interface RestCatalogEntry {
  name: string
  description: string
  transport: string
  url: string | null
  command: string | null
  args: string[]
  required_env: { name: string }[]
  needs_install: boolean
  installed: boolean
  enabled: boolean
}

/**
 * Catalog with transport details. The dashboard REST surface carries the
 * url/command the install needs; the older RPC `mcp.catalog` is the
 * fallback (its entries install via REST too — the server resolves the
 * entry by name, the app never needs the transport itself).
 */
async function fetchCatalog(): Promise<McpCatalogEntry[]> {
  try {
    const rest = await mcpApiFetch<{ entries?: RestCatalogEntry[] }>('/api/mcp/catalog', { timeoutMs: 20_000 })
    return (rest?.entries ?? []).map((e) => ({
      name: e.name,
      description: e.description ?? '',
      installed: !!e.installed,
      enabled: !!e.enabled,
      requires: (e.required_env ?? []).map((r) => r.name),
      transport: e.transport ?? 'stdio',
      url: e.url,
      command: e.command,
      args: e.args ?? [],
      needsInstall: !!e.needs_install,
    }))
  } catch (err) {
    log('warn', 'mcp', `REST catalog failed, falling back to RPC: ${String(err)}`)
    const res = await mcpRpc<{ servers?: McpCatalogEntry[] }>('mcp.catalog', {})
    return res?.servers ?? []
  }
}

/**
 * Install a catalog entry — the dashboard's official install endpoint (the
 * same one the web dashboard's Install button calls). URL/command entries
 * install synchronously; git-bootstrap entries return `background: true`
 * and land in config a little later.
 */
export async function installCatalogServer(name: string): Promise<void> {
  await mcpApiFetch<{ ok: boolean; background?: boolean }>('/api/mcp/catalog/install', {
    method: 'POST',
    body: { name, enable: true, env: {} },
    timeoutMs: 120_000,
  })
}

/** Live server/catalog refresh used after a successful pack reload/retry. */
async function refreshMcpPackState(): Promise<void> {
  await Promise.all([loadMcpServers(), loadMcpCatalog()])
}

/**
 * Install only missing servers in a curated zero-login pack sequentially, then
 * reload the active thinker (Hermes `reload.mcp` or OpenCode hub sync +
 * restart) **once** at the end instead of once per connector.
 *
 * Before computing the missing set we force a live server + catalog refresh
 * when the channel is online but the live snapshot isn't ready yet (cold
 * start / OpenCode connector still coming up). Without that, the disk-cached
 * atoms could make an already-installed or user-disabled server look missing,
 * re-installing it with `enable: true` and overwriting custom headers/env.
 */
export async function installMcpPack(packId: McpPackId): Promise<PackInstallResult> {
  if (connectorsOnline.get() && !mcpLiveReady.get()) {
    await refreshMcpPackState()
  }
  return installMissingServersOnce(packId, {
    getInstalledNames: () => collectInstalledMcpNames(mcpServers.get(), mcpCatalog.get()),
    installServer: installCatalogServer,
    reloadAgent: reloadAgentMcp,
    refreshAfter: refreshMcpPackState,
  })
}

/**
 * Retry just the agent reload for a pack whose installs succeeded but whose
 * initial reload failed (or was skipped). On success, refresh live state so
 * the cards reconcile to Installed/Active; the caller surfaces any error.
 */
export async function retryPackReload(): Promise<void> {
  await reloadAgentMcp()
  await refreshMcpPackState()
}

export interface CustomServerInput {
  name: string
  /** http(s) URL for remote servers. */
  url?: string
  /** Executable for stdio servers (npx -y …, uvx …, a local binary). */
  command?: string
  args?: string[]
  /** Optional bearer token — persisted to the machine's .env, referenced by header. */
  bearerToken?: string
}

/** Add a custom server by URL or stdio command. */
export async function addCustomServer(input: CustomServerInput): Promise<void> {
  const config: Record<string, unknown> = {}
  if (input.url) config.url = input.url
  if (input.command) {
    config.command = input.command
    if (input.args?.length) config.args = input.args
  }
  const params: Record<string, unknown> = { name: input.name, config }
  if (input.bearerToken) params.bearer_token = input.bearerToken
  await mcpRpc('mcp.servers.add', params)
}

/** Remove a server from the machine's config. */
export async function removeMcpServer(name: string): Promise<void> {
  await mcpRpc('mcp.servers.remove', { name })
}

/** Connect once, list tools, disconnect — can take ~a minute on cold npx. */
export async function testMcpServer(name: string): Promise<McpTestResult> {
  return mcpRpc<McpTestResult>('mcp.servers.test', { name })
}

/** Write an API key into the machine's .env and wire the config reference. */
export async function saveMcpApiKey(name: string, value: string): Promise<void> {
  await mcpRpc('mcp.servers.set_api_key', { name, value })
}

// ── OAuth sign-in (session-backed PKCE) ─────────────────────────────────────

/** `mcp.servers.oauth.start` → `{session_id, auth_url, flow: "pkce"}`. */
export interface McpOauthStart {
  session_id: string
  auth_url: string
  flow: string
}

/** `mcp.servers.oauth.poll` → `{status: pending|approved|error, ...}`. */
export interface McpOauthPoll {
  status: 'pending' | 'approved' | 'error'
  error?: string
  /** The gateway reports the failure here — `error` is the phone-side alias. */
  error_message?: string
}

/**
 * Begin the gateway's session-backed OAuth flow for a server: the phone
 * opens `auth_url` in its own browser, the gateway's loopback callback
 * catches the redirect on the same machine, and the client polls until the
 * flow resolves. (Remote-desktop flows via `client_redirect_uri` relay are
 * deliberately not used here — the embedded gateway is same-device.)
 */
export async function startMcpOauth(name: string): Promise<McpOauthStart> {
  return mcpRpc<McpOauthStart>('mcp.servers.oauth.start', { name })
}

/** Poll an OAuth flow started for this server. */
export async function pollMcpOauth(name: string, oauthSessionId: string): Promise<McpOauthPoll> {
  return mcpRpc<McpOauthPoll>('mcp.servers.oauth.poll', { name, session_id: oauthSessionId })
}

/** Cancel an in-flight OAuth flow, waking the gateway's callback worker. */
export async function cancelMcpOauth(name: string, oauthSessionId: string): Promise<void> {
  await mcpRpc('mcp.servers.oauth.cancel', { name, session_id: oauthSessionId })
}

/**
 * Push a config change into the running agent (`/reload-mcp`'s RPC). The
 * caller confirms first — the reload invalidates the agent's prompt cache —
 * so we pass `confirm: true` and never trip the server's confirm round-trip.
 * Safe without a session_id: it refreshes every live session.
 */
export async function reloadAgentMcp(): Promise<void> {
  if (thinkerAtom.get() === 'opencode') {
    // Re-import Hermes config into the shared registry + re-project into the
    // guest's opencode.json, then restart the OpenCode server so it re-reads
    // its mcp.servers config (it has no Hermes-style live reload).
    await mcpRpc('moch.mcpHub.sync', {})
    const restarted = await restartOpencodeServer()
    if (!restarted.ok) {
      throw new Error(restarted.error || 'Could not restart OpenCode to load connectors.')
    }
    return
  }
  await mcpRpc('reload.mcp', { confirm: true })
}
