/**
 * Ghost-Link Magic Pills — detect URLs in the chat draft and match their
 * hostnames against connectors in the shared MCP hub.
 *
 * BundledMcpCatalogEntry / McpCatalogEntry do not expose `suggest.hosts`, so
 * MCP_SUGGEST_HOSTS below is derived directly from the manifests under
 * `app/hermes-src/optional-mcps/<name>/manifest.yaml` (all 66 manifests that
 * declare `suggest.hosts`). Works in both Hermes and OpenCode modes because the
 * Connectors screen projects onto the shared `mcp-hub`.
 *
 * Pure & node-safe (zero react-native imports) so scripts/test-ghost-links.ts
 * runs in plain Node.
 */

export const MCP_SUGGEST_HOSTS: Record<string, readonly string[]> = {
  airtable: ['airtable.com'],
  algolia: ['algolia.com'],
  alltrails: ['alltrails.com'],
  amplitude: ['amplitude.com'],
  atlassian: ['atlassian.net', 'atlassian.com', 'jira.com'],
  attio: ['attio.com'],
  'aws-knowledge': ['aws.amazon.com', 'docs.aws.amazon.com'],
  betterstack: ['betterstack.com'],
  buildkite: ['buildkite.com'],
  calendly: ['calendly.com'],
  canva: ['canva.com'],
  circleci: ['circleci.com'],
  clickup: ['clickup.com'],
  close: ['close.com'],
  cloudinary: ['cloudinary.com'],
  context7: ['context7.com'],
  craft: ['craft.do'],
  datadog: ['datadoghq.com', 'datadoghq.eu'],
  deepwiki: ['deepwiki.com'],
  dropbox: ['dropbox.com'],
  exa: ['exa.ai'],
  figma: ['figma.com'],
  firecrawl: ['firecrawl.dev'],
  fireflies: ['fireflies.ai'],
  gamma: ['gamma.app'],
  github: ['github.com', 'githubusercontent.com'],
  gitlab: ['gitlab.com'],
  globalping: ['globalping.io'],
  grafana: ['grafana.net', 'grafana.com'],
  hubspot: ['hubspot.com'],
  hugging_face: ['huggingface.co', 'hf.co'],
  indeed: ['indeed.com'],
  intercom: ['intercom.com', 'intercom.io'],
  kiwi: ['kiwi.com'],
  klaviyo: ['klaviyo.com'],
  linear: ['linear.app'],
  'microsoft-learn': ['learn.microsoft.com'],
  miro: ['miro.com'],
  mixpanel: ['mixpanel.com'],
  monday: ['monday.com'],
  motherduck: ['motherduck.com'],
  neon: ['neon.tech', 'neon.com'],
  netlify: ['netlify.com'],
  notion: ['notion.so', 'notion.site'],
  paypal: ['developer.paypal.com'],
  plaid: ['plaid.com'],
  postman: ['postman.com'],
  'prisma-postgres': ['prisma.io'],
  railway: ['railway.com', 'railway.app'],
  robinhood: ['robinhood.com'],
  semgrep: ['semgrep.dev'],
  sentry: ['sentry.io'],
  serpapi: ['serpapi.com'],
  square: ['squareup.com'],
  strava: ['strava.com'],
  stripe: ['dashboard.stripe.com'],
  supabase: ['supabase.com', 'supabase.co'],
  tavily: ['tavily.com'],
  todoist: ['todoist.com'],
  trivago: ['trivago.com'],
  'twelve-data': ['twelvedata.com'],
  'twilio-docs': ['twilio.com'],
  vercel: ['vercel.com'],
  webflow: ['webflow.com'],
  wolfram: ['wolfram.com', 'wolframalpha.com'],
  'wordpress-com': ['wordpress.com'],
}

const DISPLAY_NAMES: Record<string, string> = {
  alltrails: 'AllTrails',
  'aws-knowledge': 'AWS Knowledge',
  betterstack: 'Better Stack',
  buildkite: 'Buildkite',
  circleci: 'CircleCI',
  clickup: 'ClickUp',
  datadog: 'Datadog',
  deepwiki: 'DeepWiki',
  github: 'GitHub',
  gitlab: 'GitLab',
  globalping: 'Globalping',
  hubspot: 'HubSpot',
  hugging_face: 'Hugging Face',
  'microsoft-learn': 'Microsoft Learn',
  mixpanel: 'Mixpanel',
  motherduck: 'MotherDuck',
  paypal: 'PayPal',
  'prisma-postgres': 'Prisma Postgres',
  'twelve-data': 'Twelve Data',
  'twilio-docs': 'Twilio Docs',
  webflow: 'Webflow',
  'wordpress-com': 'WordPress.com',
}

export interface GhostLinkMatch {
  connector: string
  host: string
  url: string
  installed: boolean
  enabled: boolean
}

const SCHEME_URL_RE = /https?:\/\/[^\s<>"')\]]+/gi
const BARE_DOMAIN_RE = /(?<![@\w./-])(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s<>"')\]]*/gi
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/

/** Extract unique http(s) URLs (and bare domain/path links, never emails). */
export function extractUrls(text: string): string[] {
  if (!text) return []
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string) => {
    const clean = raw.replace(TRAILING_PUNCT_RE, '')
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }

  const covered: Array<[number, number]> = []
  for (const m of text.matchAll(SCHEME_URL_RE)) {
    const idx = m.index ?? 0
    covered.push([idx, idx + m[0].length])
    push(m[0])
  }
  for (const m of text.matchAll(BARE_DOMAIN_RE)) {
    const idx = m.index ?? 0
    if (covered.some(([s, e]) => idx >= s && idx < e)) continue
    push(`https://${m[0]}`)
  }
  return out
}

/** Strict exact-or-subdomain hostname matcher (rejects notgithub.com). */
export function hostnameMatches(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^www\./, '')
  const pat = pattern.trim().toLowerCase().replace(/^www\./, '')
  if (!host || !pat) return false
  return host === pat || host.endsWith(`.${pat}`)
}

/** Human-readable name for a connector catalog slug. */
export function connectorDisplayName(slug: string): string {
  const mapped = DISPLAY_NAMES[slug]
  if (mapped) return mapped
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function findConnectorForHost(hostname: string): { connector: string; pattern: string } | null {
  let best: { connector: string; pattern: string } | null = null
  for (const [connector, hosts] of Object.entries(MCP_SUGGEST_HOSTS)) {
    for (const pattern of hosts) {
      if (!hostnameMatches(hostname, pattern)) continue
      if (!best || pattern.length > best.pattern.length) {
        best = { connector, pattern }
      }
    }
  }
  return best
}

/**
 * Match URLs in draft text to MCP connectors, deduplicated by connector in
 * first-seen order.
 */
export function matchGhostLinks(
  text: string,
  opts?: { installed?: Iterable<string>; enabled?: Iterable<string>; max?: number },
): GhostLinkMatch[] {
  const max = Math.max(0, opts?.max ?? 3)
  if (!text || max === 0) return []
  const installedSet = new Set(opts?.installed ?? [])
  const enabledSet = new Set(opts?.enabled ?? [])
  const seen = new Set<string>()
  const out: GhostLinkMatch[] = []

  for (const url of extractUrls(text)) {
    if (out.length >= max) break
    let hostname = ''
    try {
      hostname = new URL(url).hostname
    } catch {
      continue
    }
    const hit = findConnectorForHost(hostname)
    if (!hit || seen.has(hit.connector)) continue
    seen.add(hit.connector)
    out.push({
      connector: hit.connector,
      host: hostname.toLowerCase().replace(/^www\./, ''),
      url,
      installed: installedSet.has(hit.connector),
      enabled: enabledSet.has(hit.connector),
    })
  }

  return out
}
