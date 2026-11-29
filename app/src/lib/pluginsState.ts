/**
 * Plugin management — the phone-side of the gateway's `plugins.manage` RPC.
 *
 * Hermes loads its agent plugins at startup (bundled + user-installed); the
 * gateway exposes them over one action-dispatched method that mirrors
 * `hermes plugins` on the machine: `list` (rows + counts) and `toggle`
 * (a config write — takes effect on the NEXT session/restart, never live).
 * This slice stops at those two actions on purpose: `install`/`update` live
 * on the same method, so a later slice can add them without touching the
 * screen.
 */
import { atom } from 'nanostores'
import { isConnected, rpc } from './gateway'
import { JsonRpcGatewayError, JSON_RPC_METHOD_NOT_FOUND } from '../protocol/json-rpc-gateway'
import { log } from './log'

/** One installed plugin — `plugins.manage list`'s AgentPluginRow. */
export interface AgentPlugin {
  name: string
  /** Canonical registry key — bare names collide across category dirs. */
  key: string
  version: string
  description: string
  /** 'bundled' | 'user' (anything else reads raw). */
  source: string
  /** 'enabled' | 'disabled' | 'not enabled'. */
  status: string
  portable: boolean
  install_dir: string
  has_desktop_half: boolean
  /** Catalog provenance — present on catalog installs only. */
  catalog_name?: string | null
  catalog_tier?: string | null
  installed_sha?: string | null
  catalog_sha?: string | null
  catalog_version?: string | null
  update_available?: boolean | null
  /** `--ref` installs: the pinned revision. */
  pinned_sha?: string | null
}

/** `plugins.manage list` payload (a toggle returns just `plugin`). */
interface PluginsListResult {
  plugins?: AgentPlugin[]
  user_count?: number
  bundled_count?: number
  warnings?: string[]
  missing_env?: string[]
}

export const plugins = atom<AgentPlugin[]>([])
export const pluginCounts = atom<{ user: number; bundled: number }>({ user: 0, bundled: 0 })
/** Gateway warnings for the current install — shown when non-empty. */
export const pluginWarnings = atom<string[]>([])
/** Env KEY NAMES the machine is missing for some plugin (names, no values). */
export const pluginMissingEnv = atom<string[]>([])
export const pluginsLoading = atom(false)
/**
 * Last `plugins.manage` failure message (non-`-32601`), so the screen can
 * show an error banner with Retry instead of a silent empty list.
 */
export const pluginError = atom<string | null>(null)
/**
 * True once the gateway answered -32601 for a plugins.manage call — the
 * connected hermes predates the Plugins Hub RPC, so the screen shows an
 * upgrade hint instead of a bare error.
 */
export const pluginsUnsupported = atom(false)
/** Canonical key of the row with an in-flight toggle (per-row busy state). */
export const pluginToggling = atom<string | null>(null)

function isMethodNotFound(err: unknown): boolean {
  return err instanceof JsonRpcGatewayError && err.code === JSON_RPC_METHOD_NOT_FOUND
}

/** Installed plugins + counts in one pass; warnings/env gaps ride along. */
export async function loadPlugins(): Promise<void> {
  if (!isConnected.get()) return
  pluginsLoading.set(true)
  try {
    const res = await rpc<PluginsListResult>('plugins.manage', { action: 'list' })
    plugins.set(res?.plugins ?? [])
    pluginCounts.set({ user: res?.user_count ?? 0, bundled: res?.bundled_count ?? 0 })
    pluginWarnings.set(res?.warnings ?? [])
    pluginMissingEnv.set(res?.missing_env ?? [])
    pluginsUnsupported.set(false)
    pluginError.set(null)
  } catch (err) {
    if (isMethodNotFound(err)) {
      pluginsUnsupported.set(true)
      plugins.set([])
    } else {
      log('warn', 'plugins', `plugins.manage list failed: ${String(err)}`)
      pluginError.set(err instanceof Error ? err.message : String(err))
    }
  } finally {
    pluginsLoading.set(false)
  }
}

/**
 * Flip a plugin's enabled flag. Config-only: the change lands on the next
 * session/restart. Resolves with the refreshed row so the caller can patch
 * the list in place instead of paying a full reload.
 */
export async function togglePlugin(key: string, enable: boolean): Promise<AgentPlugin | undefined> {
  pluginToggling.set(key)
  try {
    const res = await rpc<{ ok?: boolean; unchanged?: boolean; name?: string; plugin?: AgentPlugin }>(
      'plugins.manage',
      { action: 'toggle', key, enable },
    )
    return res?.plugin
  } finally {
    pluginToggling.set(null)
  }
}
