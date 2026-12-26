// Zero-login MCP starter packs, Keyless Research Mode, single-reload batch
// installer, and connector logo parity. Pure: no RN runtime required.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KEYLESS_RESEARCH_PACK,
  MCP_STARTER_PACKS,
  ZERO_LOGIN_MCPS,
  classifyPackInstallResult,
  collectActiveMcpNames,
  collectDisabledMcpNames,
  collectInstalledMcpNames,
  getKeylessResearchStatus,
  getMcpPack,
  getPackInstallState,
  installMissingServersOnce,
} from '../src/lib/mcpPacks'
import { connectors } from '../src/lib/i18n/connectors'

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MCPS_DIR = path.join(APP_ROOT, 'hermes-src', 'optional-mcps')
const LOGOS_FILE = path.join(APP_ROOT, 'src', 'lib', 'mcpLogos.ts')
const MCP_STATE_FILE = path.join(APP_ROOT, 'src', 'lib', 'mcpState.ts')

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function readManifestMeta(name: string): { authType: string | null; transportType: string | null } | null {
  const manifestPath = path.join(MCPS_DIR, name, 'manifest.yaml')
  if (!fs.existsSync(manifestPath)) return null
  const text = fs.readFileSync(manifestPath, 'utf8')
  const authMatch = text.match(/^auth:\s*\n\s*type:\s*(\S+)/m)
  const transportMatch = text.match(/^transport:\s*\n\s*type:\s*(\S+)/m)
  return {
    authType: authMatch ? authMatch[1] : null,
    transportType: transportMatch ? transportMatch[1] : null,
  }
}

function isValidPng(filePath: string): { ok: boolean; width: number; height: number } {
  if (!fs.existsSync(filePath)) return { ok: false, width: 0, height: 0 }
  const buf = fs.readFileSync(filePath)
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (buf.length < 24 || !sig.every((b, i) => buf[i] === b)) {
    return { ok: false, width: 0, height: 0 }
  }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return { ok: width > 0 && height > 0, width, height }
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

async function main() {
  // ── Pack definitions ───────────────────────────────────────────────────────
  check(
    'four starter packs defined in order',
    sameList(
      MCP_STARTER_PACKS.map((p) => p.id),
      ['weekend-escape', 'research-scout', 'pocket-polymath', 'cloud-oracle'],
    ),
  )
  check(
    'weekend-escape servers match brief',
    sameList(getMcpPack('weekend-escape').servers, ['kiwi', 'trivago', 'alltrails']),
  )
  check(
    'research-scout servers match brief',
    sameList(getMcpPack('research-scout').servers, ['exa', 'deepwiki', 'context7']),
  )
  check(
    'pocket-polymath servers match brief',
    sameList(getMcpPack('pocket-polymath').servers, ['wolfram', 'deepwiki', 'context7']),
  )
  check(
    'cloud-oracle servers match brief',
    sameList(getMcpPack('cloud-oracle').servers, ['aws-knowledge', 'microsoft-learn', 'twilio-docs']),
  )
  check(
    'keyless research pack servers match brief',
    sameList(KEYLESS_RESEARCH_PACK.servers, ['exa', 'deepwiki', 'wolfram']),
  )

  for (const pack of [...MCP_STARTER_PACKS, KEYLESS_RESEARCH_PACK]) {
    const unique = new Set(pack.servers)
    check(
      `pack ${pack.id} has 3 unique zero-login internet servers`,
      pack.servers.length === 3 && unique.size === 3 && pack.auth === 'none' && pack.usesInternet === true,
    )
  }

  // ── Manifest auth: none parity ─────────────────────────────────────────────
  const manifestDirs = fs
    .readdirSync(MCPS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()

  const actualZeroLogin = manifestDirs.filter((name) => readManifestMeta(name)?.authType === 'none')
  check(
    'ZERO_LOGIN_MCPS matches exact auth:none manifest set',
    sameList([...ZERO_LOGIN_MCPS].sort(), actualZeroLogin),
    `expected ${actualZeroLogin.join(', ')}`,
  )

  const referenced = new Set<string>([
    ...ZERO_LOGIN_MCPS,
    ...MCP_STARTER_PACKS.flatMap((p) => p.servers),
    ...KEYLESS_RESEARCH_PACK.servers,
  ])
  for (const name of referenced) {
    const meta = readManifestMeta(name)
    check(
      `manifest ${name} is remote http + auth:none`,
      meta !== null && meta.authType === 'none' && meta.transportType === 'http',
      JSON.stringify(meta),
    )
  }

  // ── Status & install state helpers ─────────────────────────────────────────
  check('keyless status off with empty set', getKeylessResearchStatus(new Set()) === 'off')
  check('keyless status off with unrelated server', getKeylessResearchStatus(new Set(['kiwi'])) === 'off')
  check('keyless status partial with 1/3', getKeylessResearchStatus(new Set(['exa'])) === 'partial')
  check('keyless status partial with 2/3', getKeylessResearchStatus(new Set(['exa', 'wolfram'])) === 'partial')
  check('keyless status active with 3/3', getKeylessResearchStatus(new Set(['exa', 'deepwiki', 'wolfram'])) === 'active')

  const disabledServers = [
    { name: 'exa', enabled: true },
    { name: 'deepwiki', enabled: false },
    { name: 'wolfram', enabled: true },
  ]
  const staleCatalog = [
    { name: 'exa', installed: true, enabled: true },
    { name: 'deepwiki', installed: true, enabled: true },
    { name: 'wolfram', installed: true, enabled: true },
  ]
  const installedSet = collectInstalledMcpNames(disabledServers, staleCatalog)
  const activeSet = collectActiveMcpNames(disabledServers, staleCatalog)
  check(
    'installed state counts disabled server as installed (no re-install)',
    getPackInstallState(KEYLESS_RESEARCH_PACK.servers, installedSet).complete === true,
  )
  check(
    'active state honors disabled server over stale catalog flag',
    getKeylessResearchStatus(activeSet) === 'partial' && !activeSet.has('deepwiki'),
  )
  const partialState = getPackInstallState(['kiwi', 'trivago', 'alltrails'], new Set(['trivago']))
  check(
    'partial pack install state lists only missing servers',
    partialState.installedCount === 1 &&
      partialState.total === 3 &&
      !partialState.complete &&
      sameList(partialState.missing, ['kiwi', 'alltrails']),
  )

  // Disabled-but-installed servers are NOT missing: the pack flow must not
  // re-install (and thus re-enable / overwrite headers for) them.
  const disabledNameSet = collectDisabledMcpNames(disabledServers)
  check(
    'collectDisabledMcpNames captures only enabled===false rows',
    disabledNameSet.size === 1 && disabledNameSet.has('deepwiki'),
  )
  const stateWithDisabled = getPackInstallState(
    KEYLESS_RESEARCH_PACK.servers,
    installedSet,
    disabledNameSet,
  )
  check(
    'disabled installed server is complete + listed disabled, not missing',
    stateWithDisabled.complete === true &&
      stateWithDisabled.missing.length === 0 &&
      sameList(stateWithDisabled.disabled, ['deepwiki']),
  )
  const stateWithoutDisabledArg = getPackInstallState(KEYLESS_RESEARCH_PACK.servers, installedSet)
  check(
    'getPackInstallState defaults disabled set to empty (back-compat)',
    stateWithoutDisabledArg.complete === true && stateWithoutDisabledArg.disabled.length === 0,
  )

  // ── Batch install single-reload semantics ──────────────────────────────────
  {
    const installed: string[] = []
    let reloads = 0
    let refreshes = 0
    let inFlight = 0
    let maxInFlight = 0

    const res = await installMissingServersOnce('weekend-escape', {
      getInstalledNames: () => [],
      installServer: async (name) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 5))
        installed.push(name)
        inFlight--
      },
      reloadAgent: async () => {
        reloads++
      },
      refreshAfter: async () => {
        refreshes++
      },
    })

    check(
      'full pack install runs sequentially and reloads ONCE',
      sameList(installed, ['kiwi', 'trivago', 'alltrails']) &&
        maxInFlight === 1 &&
        reloads === 1 &&
        refreshes === 1 &&
        res.reloaded === true &&
        res.skipped.length === 0 &&
        res.failed.length === 0,
    )
  }

  {
    const installed: string[] = []
    let reloads = 0
    const res = await installMissingServersOnce('research-scout', {
      getInstalledNames: () => ['exa', 'context7'],
      installServer: async (name) => {
        installed.push(name)
      },
      reloadAgent: async () => {
        reloads++
      },
    })
    check(
      'partial pack skips installed entries and reloads ONCE',
      sameList(installed, ['deepwiki']) &&
        sameList(res.skipped, ['exa', 'context7']) &&
        reloads === 1 &&
        res.reloaded === true,
    )
  }

  {
    let installs = 0
    let reloads = 0
    let refreshes = 0
    const res = await installMissingServersOnce('pocket-polymath', {
      getInstalledNames: () => ['wolfram', 'deepwiki', 'context7'],
      installServer: async () => {
        installs++
      },
      reloadAgent: async () => {
        reloads++
      },
      refreshAfter: async () => {
        refreshes++
      },
    })
    check(
      'already-complete pack does 0 installs and 0 reloads',
      installs === 0 && reloads === 0 && refreshes === 0 && res.reloaded === false && res.skipped.length === 3,
    )
  }

  {
    let reloads = 0
    const res = await installMissingServersOnce('cloud-oracle', {
      getInstalledNames: () => ['aws-knowledge'],
      installServer: async (name) => {
        if (name === 'twilio-docs') throw new Error('network down')
      },
      reloadAgent: async () => {
        reloads++
      },
    })
    check(
      'partial failure still reloads ONCE for succeeded installs',
      sameList(res.installed, ['microsoft-learn']) &&
        sameList(res.skipped, ['aws-knowledge']) &&
        res.failed.length === 1 &&
        res.failed[0].name === 'twilio-docs' &&
        reloads === 1 &&
        res.reloaded === true,
    )
  }

  {
    let reloads = 0
    const res = await installMissingServersOnce('keyless-research', {
      getInstalledNames: () => ['exa'],
      installServer: async () => {
        throw new Error('offline')
      },
      reloadAgent: async () => {
        reloads++
      },
    })
    check(
      'all-failed pack performs 0 reloads',
      res.installed.length === 0 && res.failed.length === 2 && reloads === 0 && res.reloaded === false,
    )
  }

  {
    let refreshes = 0
    const res = await installMissingServersOnce('keyless-research', {
      getInstalledNames: () => ['exa', 'deepwiki'],
      installServer: async () => {},
      reloadAgent: async () => {
        throw new Error('reload timeout')
      },
      refreshAfter: async () => {
        refreshes++
      },
    })
    check(
      'reload failure is captured and refreshAfter is SKIPPED (no false ready state)',
      sameList(res.installed, ['wolfram']) &&
        res.reloaded === false &&
        res.reloadError === 'reload timeout' &&
        refreshes === 0,
    )
    const report = classifyPackInstallResult(res)
    check(
      'classifier marks install-only reload failure as reload-failed',
      report.kind === 'reload-failed' &&
        report.reloadFailed === true &&
        report.failed.length === 0 &&
        report.reloadError === 'reload timeout',
    )
  }

  // P1 regression: partial install AND reload failure must both surface.
  // The old UI branch order checked failed.length before reloadError, so the
  // reload error was silently dropped. The classifier must carry both.
  {
    let reloads = 0
    let refreshes = 0
    const res = await installMissingServersOnce('cloud-oracle', {
      getInstalledNames: () => [],
      installServer: async (name) => {
        // aws-knowledge + microsoft-learn install; twilio-docs fails.
        if (name === 'twilio-docs') throw new Error('network down')
      },
      reloadAgent: async () => {
        reloads++
        throw new Error('agent busy')
      },
      refreshAfter: async () => {
        refreshes++
      },
    })
    check(
      'partial install + failed reload: installs, failures, and reload error all present',
      sameList(res.installed, ['aws-knowledge', 'microsoft-learn']) &&
        res.failed.length === 1 &&
        res.failed[0].name === 'twilio-docs' &&
        reloads === 1 &&
        res.reloaded === false &&
        res.reloadError === 'agent busy' &&
        refreshes === 0,
    )
    const report = classifyPackInstallResult(res)
    check(
      'classifier keeps BOTH partial failures and reload failure (combined kind)',
      report.kind === 'partial-reload-failed' &&
        report.reloadFailed === true &&
        report.installed.length === 2 &&
        report.failed.length === 1 &&
        report.reloadError === 'agent busy',
    )
  }

  // Classifier ordering/kind matrix for the pure result shapes.
  {
    const base = { packId: 'weekend-escape' as const, skipped: [] as string[] }
    const allFailed = classifyPackInstallResult({
      ...base, installed: [], failed: [{ name: 'kiwi', error: 'x' }], reloaded: false,
    })
    const partial = classifyPackInstallResult({
      ...base, installed: ['kiwi'], failed: [{ name: 'trivago', error: 'x' }], reloaded: true,
    })
    const ready = classifyPackInstallResult({
      ...base, installed: ['kiwi'], failed: [], reloaded: true,
    })
    const none = classifyPackInstallResult({
      ...base, installed: [], failed: [], reloaded: false,
    })
    check(
      'classifier kind matrix: all-failed / partial / ready / none',
      allFailed.kind === 'all-failed' && allFailed.reloadFailed === false &&
        partial.kind === 'partial' && partial.reloadFailed === false &&
        ready.kind === 'ready' &&
        none.kind === 'none',
    )
  }

  const mcpStateSource = fs.readFileSync(MCP_STATE_FILE, 'utf8')
  check(
    'installMcpPack in mcpState.ts delegates to installMissingServersOnce with reloadAgentMcp',
    mcpStateSource.includes('export async function installMcpPack') &&
      mcpStateSource.includes('installMissingServersOnce(packId') &&
      mcpStateSource.includes('reloadAgent: reloadAgentMcp'),
  )
  check(
    'mcpState gates pack install on live readiness and force-refreshes before snapshot',
    mcpStateSource.includes('export const mcpLiveReady') &&
      mcpStateSource.includes('mcpLiveReady.get()') &&
      mcpStateSource.includes('refreshMcpPackState()'),
  )
  check(
    'mcpState exposes retryPackReload that reloads then refreshes live state',
    mcpStateSource.includes('export async function retryPackReload') &&
      /retryPackReload[\s\S]*?reloadAgentMcp\(\)[\s\S]*?refreshMcpPackState\(\)/.test(mcpStateSource),
  )

  // connectors.tsx must surface partial failures + reload error together and
  // keep a failed-reload pack out of the fully-ready card state.
  const connectorsFile = path.join(APP_ROOT, 'app', '(tabs)', 'connectors.tsx')
  const connectorsSource = fs.readFileSync(connectorsFile, 'utf8')
  check(
    'connectors installPack classifies result and handles combined partial-reload failure',
    connectorsSource.includes('classifyPackInstallResult') &&
      connectorsSource.includes("case 'partial-reload-failed'") &&
      connectorsSource.includes('packPartialReloadFailed') &&
      connectorsSource.includes('retryPackReloadAction'),
  )
  check(
    'connectors gates pack actions until live state is ready',
    connectorsSource.includes('mcpLiveReady') &&
      connectorsSource.includes('packStateStale') &&
      connectorsSource.includes('collectDisabledMcpNames'),
  )

  // ── Logo parity ────────────────────────────────────────────────────────────
  const logosSource = fs.readFileSync(LOGOS_FILE, 'utf8')
  const mappedEntries = new Map<string, string>()
  for (const match of logosSource.matchAll(/"([^"]+)":\s*require\("([^"]+)"\)/g)) {
    mappedEntries.set(match[1], match[2])
  }

  const missingLogos = manifestDirs.filter((name) => !mappedEntries.has(name))
  check(
    'every optional-mcps manifest has a bundled logo in mcpLogos.ts',
    missingLogos.length === 0,
    missingLogos.length ? `missing: ${missingLogos.join(', ')}` : `${manifestDirs.length} manifests covered`,
  )

  for (const target of ['exa', 'firecrawl', 'github', 'hubspot', 'serpapi', 'tavily']) {
    const reqPath = mappedEntries.get(target)
    const absPath = reqPath ? path.resolve(path.dirname(LOGOS_FILE), reqPath) : ''
    const png = absPath ? isValidPng(absPath) : { ok: false, width: 0, height: 0 }
    check(
      `required logo ${target} resolves to valid PNG`,
      !!reqPath && png.ok,
      reqPath ? `${reqPath} (${png.width}x${png.height})` : 'unmapped',
    )
  }

  const brokenLogos: string[] = []
  for (const [name, reqPath] of mappedEntries) {
    const absPath = path.resolve(path.dirname(LOGOS_FILE), reqPath)
    if (!isValidPng(absPath).ok) brokenLogos.push(`${name} -> ${reqPath}`)
  }
  check(
    'every mapped logo in mcpLogos.ts exists as a valid PNG',
    brokenLogos.length === 0,
    brokenLogos.length ? brokenLogos.join(', ') : `${mappedEntries.size} logos verified`,
  )

  // ── i18n parity for pack keys ──────────────────────────────────────────────
  const requiredPackKeys = [...MCP_STARTER_PACKS, KEYLESS_RESEARCH_PACK].flatMap((p) => [
    p.titleKey,
    p.subtitleKey,
  ])
  for (const locale of ['en', 'ar', 'zh', 'fr'] as const) {
    const bundle = connectors[locale]
    const missing = requiredPackKeys.filter((k) => !bundle[k]?.trim())
    check(
      `i18n ${locale} covers all pack + keyless research keys`,
      missing.length === 0,
      missing.join(', '),
    )
  }

  console.log(`\n${pass}/${pass + fail} passed, ${fail} failed`)
  if (fail) process.exit(1)
}

void main()
