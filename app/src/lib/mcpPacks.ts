/**
 * Curated zero-login MCP starter packs + Keyless Research Mode.
 *
 * Every server referenced here is a remote vendor-hosted HTTP manifest with
 * `auth: type: none` under `app/hermes-src/optional-mcps/` — no accounts,
 * OAuth flows, or API keys are needed to install them. They DO use the
 * internet when called by the agent.
 *
 * Kept pure (no React Native imports) so Node unit tests under `scripts/`
 * can validate pack definitions, auth parity, and batch-install semantics.
 */

export type McpPackId =
  | 'weekend-escape'
  | 'research-scout'
  | 'pocket-polymath'
  | 'cloud-oracle'
  | 'keyless-research'

export type McpPackIcon = 'globe' | 'search' | 'atom' | 'server' | 'sparkles'

export type KeylessResearchStatus = 'active' | 'partial' | 'off'

export interface McpStarterPack {
  id: McpPackId
  titleKey: string
  subtitleKey: string
  icon: McpPackIcon
  servers: readonly [string, string, string]
  auth: 'none'
  usesInternet: true
}

/** Exact set of remote `auth: none` manifests bundled in the catalog. */
export const ZERO_LOGIN_MCPS = [
  'alltrails',
  'aws-knowledge',
  'context7',
  'deepwiki',
  'exa',
  'kiwi',
  'microsoft-learn',
  'trivago',
  'twilio-docs',
  'wolfram',
] as const

/** Four curated zero-login 3-connector packs shown in Connectors → Browse. */
export const MCP_STARTER_PACKS: readonly McpStarterPack[] = [
  {
    id: 'weekend-escape',
    titleKey: 'connectors.pack.weekendEscape.title',
    subtitleKey: 'connectors.pack.weekendEscape.desc',
    icon: 'globe',
    servers: ['kiwi', 'trivago', 'alltrails'],
    auth: 'none',
    usesInternet: true,
  },
  {
    id: 'research-scout',
    titleKey: 'connectors.pack.researchScout.title',
    subtitleKey: 'connectors.pack.researchScout.desc',
    icon: 'search',
    servers: ['exa', 'deepwiki', 'context7'],
    auth: 'none',
    usesInternet: true,
  },
  {
    id: 'pocket-polymath',
    titleKey: 'connectors.pack.pocketPolymath.title',
    subtitleKey: 'connectors.pack.pocketPolymath.desc',
    icon: 'atom',
    servers: ['wolfram', 'deepwiki', 'context7'],
    auth: 'none',
    usesInternet: true,
  },
  {
    id: 'cloud-oracle',
    titleKey: 'connectors.pack.cloudOracle.title',
    subtitleKey: 'connectors.pack.cloudOracle.desc',
    icon: 'server',
    servers: ['aws-knowledge', 'microsoft-learn', 'twilio-docs'],
    auth: 'none',
    usesInternet: true,
  },
] as const

/** One-tap research loadout (Moch's built-in `moch-browser` is already active). */
export const KEYLESS_RESEARCH_PACK: McpStarterPack = {
  id: 'keyless-research',
  titleKey: 'connectors.research.title',
  subtitleKey: 'connectors.research.body',
  icon: 'sparkles',
  servers: ['exa', 'deepwiki', 'wolfram'],
  auth: 'none',
  usesInternet: true,
}

export function getMcpPack(packId: McpPackId): McpStarterPack {
  if (packId === KEYLESS_RESEARCH_PACK.id) return KEYLESS_RESEARCH_PACK
  const found = MCP_STARTER_PACKS.find((pack) => pack.id === packId)
  if (!found) throw new Error(`Unknown MCP pack: ${packId}`)
  return found
}

export function collectInstalledMcpNames(
  servers: readonly { name: string }[],
  catalog: readonly { name: string; installed: boolean }[] = [],
): Set<string> {
  const installed = new Set<string>()
  for (const s of servers) installed.add(s.name)
  for (const c of catalog) {
    if (c.installed) installed.add(c.name)
  }
  return installed
}

export function collectActiveMcpNames(
  servers: readonly { name: string; enabled?: boolean }[],
  catalog: readonly { name: string; installed: boolean; enabled?: boolean }[] = [],
): Set<string> {
  const knownDisabled = new Set<string>()
  const active = new Set<string>()
  for (const s of servers) {
    if (s.enabled === false) knownDisabled.add(s.name)
    else active.add(s.name)
  }
  for (const c of catalog) {
    if (c.installed && c.enabled !== false && !knownDisabled.has(c.name)) {
      active.add(c.name)
    }
  }
  return active
}

export interface PackInstallState {
  installedCount: number
  total: number
  missing: string[]
  complete: boolean
}

export function getPackInstallState(
  servers: readonly string[],
  installedNames: ReadonlySet<string>,
): PackInstallState {
  const missing = servers.filter((name) => !installedNames.has(name))
  const installedCount = servers.length - missing.length
  return {
    installedCount,
    total: servers.length,
    missing,
    complete: missing.length === 0,
  }
}

/** Status of Keyless Research Mode (`exa` + `deepwiki` + `wolfram`). */
export function getKeylessResearchStatus(activeNames: ReadonlySet<string>): KeylessResearchStatus {
  const count = KEYLESS_RESEARCH_PACK.servers.filter((name) => activeNames.has(name)).length
  if (count === KEYLESS_RESEARCH_PACK.servers.length) return 'active'
  if (count > 0) return 'partial'
  return 'off'
}

export interface BatchInstallDeps {
  getInstalledNames: () => Iterable<string>
  installServer: (name: string) => Promise<void>
  reloadAgent: () => Promise<void>
  refreshAfter?: () => Promise<void>
}

export interface PackInstallResult {
  packId: McpPackId
  installed: string[]
  skipped: string[]
  failed: { name: string; error: string }[]
  reloaded: boolean
  reloadError?: string
}

/**
 * Install only the missing servers in a pack sequentially (avoiding concurrent
 * writes to the guest's MCP config) and reload the active thinker **once** at
 * the end when at least one server was installed.
 */
export async function installMissingServersOnce(
  packId: McpPackId,
  deps: BatchInstallDeps,
): Promise<PackInstallResult> {
  const pack = getMcpPack(packId)
  const installedSet = new Set(deps.getInstalledNames())
  const skipped: string[] = []
  const missing: string[] = []

  for (const name of pack.servers) {
    if (installedSet.has(name)) skipped.push(name)
    else missing.push(name)
  }

  const installed: string[] = []
  const failed: { name: string; error: string }[] = []

  for (const name of missing) {
    try {
      await deps.installServer(name)
      installed.push(name)
    } catch (err) {
      failed.push({ name, error: err instanceof Error ? err.message : String(err) })
    }
  }

  let reloaded = false
  let reloadError: string | undefined

  if (installed.length > 0) {
    try {
      await deps.reloadAgent()
      reloaded = true
    } catch (err) {
      reloadError = err instanceof Error ? err.message : String(err)
    } finally {
      if (deps.refreshAfter) {
        try {
          await deps.refreshAfter()
        } catch {
          // Non-fatal: the next focus/manual refresh reconciles state.
        }
      }
    }
  }

  return {
    packId,
    installed,
    skipped,
    failed,
    reloaded,
    reloadError,
  }
}
