/**
 * Brag Cards & local "Mochi Almanac" pure helpers.
 *
 * Strictly zero runtime React Native / Expo imports so scripts/test-brag-card.ts
 * runs cleanly in plain Node. Every calculation happens on-device with zero
 * telemetry and zero network calls.
 *
 * Visual palette follows DESIGN.md ("Quiet Product Page"):
 *   bg #0a0813 · card #151220 · cream #f6ece1 · single #f79236 stamp
 *   mint #4ade80 "On this phone" status dot · system UI + monospace data
 */
import type { Locale } from './i18n/types'

export const BRAG_PALETTE = {
  bg: '#0a0813',
  bgSoft: '#100e1a',
  card: '#151220',
  elevated: '#1a1727',
  text: '#ffffff',
  dim: '#b4b1c4',
  faint: '#86829b',
  cream: '#f6ece1',
  navy: '#2b283b',
  accent: '#f79236',
  onAccent: '#2e1a08',
  accentLine: 'rgba(247, 146, 54, 0.38)',
  green: '#4ade80',
  greenTint: 'rgba(74, 222, 128, 0.12)',
  line: 'rgba(248, 239, 229, 0.11)',
  lineStrong: 'rgba(248, 239, 229, 0.2)',
  fontSans: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  fontMono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
} as const

export const BRAG_APP_VERSION = '1.0.53-beta.19'
export const BRAG_SITE_HOST = 'moch.softland.tech'

export interface RedactOptions {
  /** Strip local filesystem paths and API-key-like secrets. Defaults to true. */
  hidePathsAndKeys?: boolean
  /** Optional user-selected literal substrings to redact before sharing. */
  extraSubstrings?: readonly string[]
}

export interface RedactResult {
  text: string
  redactedCount: number
}

// Secret / auth token patterns run before path patterns so tokens containing
// "/" or "=" are masked completely as [redacted] instead of partial [path].
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const KEY_ASSIGN_RE = /\b(api[_-]?key|access[_-]?token|secret|password)(\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{8,})(["']?)/gi
const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g,
]

// Preserve leading delimiter so URLs like https://example.com/home/page are untouched.
const POSIX_PATH_RE = /(^|[\s"'`(=:])(\/(?:data|home|root|Users|mnt|storage|var|opt|etc|tmp|proc|srv)(?:\/[^\s"'`),;:\]>]*[^\s"'`),;:\]>.]|\/[^\s"'`),;:\]>.]|\/)?)/g
const WIN_PATH_RE = /(^|[\s"'`(=:])([A-Za-z]:\\(?:[^\s"'`),;:\]>]*[^\s"'`),;:\]>.]|[^\s"'`),;:\]>.]))/g

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Redact filesystem paths, API-key-like tokens, and user-chosen substrings
 * strictly locally before a snippet is copied or shared.
 */
export function redactForShare(text: string, opts: RedactOptions = {}): RedactResult {
  const hidePathsAndKeys = opts.hidePathsAndKeys !== false
  let out = text
  let redactedCount = 0

  if (hidePathsAndKeys) {
    out = out.replace(BEARER_RE, (_m, scheme: string) => {
      redactedCount++
      return `${scheme} [redacted]`
    })

    out = out.replace(KEY_ASSIGN_RE, (_m, key: string, sep: string, _val: string, close: string) => {
      redactedCount++
      return `${key}${sep}[redacted]${close}`
    })

    for (const re of SECRET_TOKEN_PATTERNS) {
      out = out.replace(re, () => {
        redactedCount++
        return '[redacted]'
      })
    }

    out = out.replace(POSIX_PATH_RE, (_m, lead: string) => {
      redactedCount++
      return `${lead}[path]`
    })

    out = out.replace(WIN_PATH_RE, (_m, lead: string) => {
      redactedCount++
      return `${lead}[path]`
    })
  }

  if (opts.extraSubstrings?.length) {
    const needles = Array.from(
      new Set(
        opts.extraSubstrings
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
      ),
    ).sort((a, b) => b.length - a.length)

    for (const needle of needles) {
      const re = new RegExp(escapeRegex(needle), 'gi')
      out = out.replace(re, () => {
        redactedCount++
        return '[redacted]'
      })
    }
  }

  return { text: out, redactedCount }
}

/** Lightweight markdown cleanup so card excerpts read naturally. */
export function stripMarkdownForCard(text: string): string {
  return text
    .replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, body: string) => body.trim())
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[#>*-]\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface AlmanacMessageLike {
  role: 'user' | 'assistant'
  ts: number
  cmd?: unknown
  status?: 'ok' | 'failed' | 'unconfirmed'
}

export interface AlmanacStats {
  totalMessages: number
  userMessages: number
  assistantReplies: number
  turns: number
  activeDays: number
  longestReplyStreak: number
  currentStreakDays: number
  windowDays: number
}

const MS_PER_DAY = 86_400_000

/** Timezone-local calendar day index, DST-safe via Date.UTC on local Y/M/D. */
function localDayNumber(ts: number): number {
  const d = new Date(ts)
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / MS_PER_DAY)
}

/**
 * Local-only Mochi Almanac calculator. Counts turns, messages, active days,
 * and longest consecutive reply-day streak strictly from the on-device list.
 */
export function computeAlmanacStats(
  messages: readonly AlmanacMessageLike[],
  now: number = Date.now(),
): AlmanacStats {
  const valid = messages
    .filter((m) => m.cmd == null && Number.isFinite(m.ts) && m.ts > 0)
    .slice()
    .sort((a, b) => a.ts - b.ts)

  let userMessages = 0
  let assistantReplies = 0
  let turns = 0
  let awaitingReply = false

  const activeDaySet = new Set<number>()
  const replyDaySet = new Set<number>()

  for (const m of valid) {
    activeDaySet.add(localDayNumber(m.ts))
    if (m.role === 'user') {
      userMessages++
      awaitingReply = true
    } else if (m.role === 'assistant' && m.status !== 'failed') {
      assistantReplies++
      replyDaySet.add(localDayNumber(m.ts))
      if (awaitingReply) {
        turns++
        awaitingReply = false
      }
    }
  }

  const activeDaysSorted = Array.from(activeDaySet).sort((a, b) => a - b)
  const replyDaysSorted = Array.from(replyDaySet).sort((a, b) => a - b)

  let longestReplyStreak = 0
  let run = 0
  let prevDay: number | null = null
  for (const day of replyDaysSorted) {
    run = prevDay !== null && day === prevDay + 1 ? run + 1 : 1
    if (run > longestReplyStreak) longestReplyStreak = run
    prevDay = day
  }

  let currentStreakDays = 0
  if (replyDaysSorted.length > 0 && Number.isFinite(now)) {
    const today = localDayNumber(now)
    const lastReplyDay = replyDaysSorted[replyDaysSorted.length - 1]
    if (lastReplyDay === today || lastReplyDay === today - 1) {
      let expected = lastReplyDay
      for (let i = replyDaysSorted.length - 1; i >= 0; i--) {
        if (replyDaysSorted[i] === expected) {
          currentStreakDays++
          expected--
        } else if (replyDaysSorted[i] < expected) {
          break
        }
      }
    }
  }

  const windowDays =
    activeDaysSorted.length === 0
      ? 0
      : activeDaysSorted[activeDaysSorted.length - 1] - activeDaysSorted[0] + 1

  return {
    totalMessages: userMessages + assistantReplies,
    userMessages,
    assistantReplies,
    turns,
    activeDays: activeDaysSorted.length,
    longestReplyStreak,
    currentStreakDays,
    windowDays,
  }
}

const LOCALE_TO_BCP47: Record<Locale, string> = {
  ar: 'ar-SA',
  zh: 'zh-CN',
  fr: 'fr-FR',
  en: 'en-US',
}

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g
const HAN_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/g
const LATIN_CHAR_RE = /[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF]/g

/**
 * Resolve the BCP-47 speech locale for on-device expo-speech fallback.
 * Uses lightweight script detection for Arabic/Chinese message text, then
 * falls back cleanly to the active app locale.
 */
export function speechLanguageFor(text: string, locale: Locale): string {
  const sample = text.slice(0, 600)
  const arCount = (sample.match(ARABIC_CHAR_RE) ?? []).length
  const zhCount = (sample.match(HAN_CHAR_RE) ?? []).length
  const latinCount = (sample.match(LATIN_CHAR_RE) ?? []).length

  if (arCount >= 2 && arCount >= zhCount && (latinCount === 0 || arCount * 2 >= latinCount)) {
    return 'ar-SA'
  }
  if (zhCount >= 1 && (latinCount === 0 || zhCount * 2 >= latinCount)) {
    return 'zh-CN'
  }
  return LOCALE_TO_BCP47[locale] ?? 'en-US'
}

export interface BragCardStatsLabels {
  turns: string
  messages: string
  activeDays: string
  streak: string
}

export interface BragCardInput {
  excerpt: string
  stats: AlmanacStats
  thinkerLabel: string
  includeStats?: boolean
  versionLabel?: string
  locale?: Locale
  onPhoneLabel?: string
  almanacLabel?: string
  footerLine?: string
  statsLabels?: BragCardStatsLabels
}

const DEFAULT_STATS_LABELS: BragCardStatsLabels = {
  turns: 'Turns',
  messages: 'Messages',
  activeDays: 'Active days',
  streak: 'Best streak',
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').trim()
  if (!cleaned) return ['']

  const out: string[] = []
  const paragraphs = cleaned.split(/\n+/)

  for (const para of paragraphs) {
    const words = para.trim().split(/\s+/).filter(Boolean)
    if (!words.length) continue
    let current = ''
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word
      if (candidate.length <= maxChars) {
        current = candidate
      } else {
        if (current) {
          out.push(current)
          if (out.length === maxLines) {
            out[maxLines - 1] = truncateLine(out[maxLines - 1], maxChars)
            return out
          }
        }
        current = word.length > maxChars ? word.slice(0, maxChars - 1) + '…' : word
      }
    }
    if (current) {
      out.push(current)
      if (out.length === maxLines) {
        const more = paragraphs[paragraphs.length - 1] !== para
        if (more) out[maxLines - 1] = truncateLine(out[maxLines - 1], maxChars)
        return out
      }
    }
  }
  return out.length ? out : ['']
}

function truncateLine(line: string, maxChars: number): string {
  const trimmed = line.replace(/[….,;:\s]+$/, '')
  if (trimmed.length >= maxChars) return trimmed.slice(0, maxChars - 1) + '…'
  return `${trimmed}…`
}

/**
 * Format a compact plain-text share payload suitable for RN Share.share and
 * clipboard copy. Zero emojis, honest on-device footer.
 */
export function formatBragCardText(input: BragCardInput): string {
  const excerpt = input.excerpt.trim()
  const labels = input.statsLabels ?? DEFAULT_STATS_LABELS
  const onPhone = input.onPhoneLabel ?? 'On this phone'
  const version = input.versionLabel ?? BRAG_APP_VERSION
  const footer = input.footerLine ?? `${onPhone} · ${BRAG_SITE_HOST}`

  const parts: string[] = [
    `Moch (${input.thinkerLabel}) — ${onPhone}`,
    '',
    excerpt,
  ]

  if (input.includeStats !== false) {
    const { turns, totalMessages, activeDays, longestReplyStreak } = input.stats
    parts.push(
      '',
      `${input.almanacLabel ?? 'Mochi Almanac'}: ${turns} ${labels.turns.toLowerCase()} · ${totalMessages} ${labels.messages.toLowerCase()} · ${activeDays} ${labels.activeDays.toLowerCase()} · ${longestReplyStreak}d ${labels.streak.toLowerCase()}`,
    )
  }

  parts.push('', `${footer} · v${version}`)
  return parts.join('\n')
}

/**
 * Render a dependency-free SVG card strictly using DESIGN.md tokens
 * (#0a0813 ground, #151220 surface, #f6ece1 cream, single #f79236 stamp,
 * #4ade80 mint "On this phone" dot, system fonts, no emojis, no remote assets).
 */
export function buildBragCardSvg(input: BragCardInput): string {
  const width = 1080
  const includeStats = input.includeStats !== false
  const height = includeStats ? 660 : 520
  const isRtl = input.locale === 'ar'
  const onPhone = escapeXml(input.onPhoneLabel ?? 'On this phone')
  const thinker = escapeXml(input.thinkerLabel)
  const almanacLabel = escapeXml((input.almanacLabel ?? 'Mochi Almanac').toUpperCase())
  const version = escapeXml(input.versionLabel ?? BRAG_APP_VERSION)
  const footer = escapeXml(input.footerLine ?? `${BRAG_SITE_HOST}`)
  const labels = input.statsLabels ?? DEFAULT_STATS_LABELS

  const lines = wrapLines(input.excerpt, isRtl ? 46 : 52, 6)
  const excerptX = isRtl ? width - 92 : 92
  const textAnchor = isRtl ? 'end' : 'start'
  const textDir = isRtl ? ' direction="rtl"' : ''

  const excerptTspans = lines
    .map((line, idx) => `<tspan x="${excerptX}" dy="${idx === 0 ? 0 : 42}">${escapeXml(line)}</tspan>`)
    .join('')

  const statY = 478
  const statCells = [
    { key: labels.turns, val: String(input.stats.turns) },
    { key: labels.messages, val: String(input.stats.totalMessages) },
    { key: labels.activeDays, val: String(input.stats.activeDays) },
    { key: labels.streak, val: `${input.stats.longestReplyStreak}d` },
  ]
  const cellW = 224
  const statsMarkup = includeStats
    ? [
        `<text x="92" y="${statY - 22}" fill="${BRAG_PALETTE.faint}" font-family="${BRAG_PALETTE.fontSans}" font-size="13" font-weight="600" letter-spacing="2.2">${almanacLabel}</text>`,
        `<rect x="92" y="${statY}" width="${cellW * 4}" height="86" rx="14" fill="${BRAG_PALETTE.bgSoft}" stroke="${BRAG_PALETTE.line}" stroke-width="1"/>`,
        ...statCells.map((cell, i) => {
          const x = 92 + i * cellW
          const divider =
            i > 0
              ? `<line x1="${x}" y1="${statY + 14}" x2="${x}" y2="${statY + 72}" stroke="${BRAG_PALETTE.line}" stroke-width="1"/>`
              : ''
          return `${divider}<text x="${x + 22}" y="${statY + 32}" fill="${BRAG_PALETTE.faint}" font-family="${BRAG_PALETTE.fontSans}" font-size="12" font-weight="600" letter-spacing="1.4">${escapeXml(cell.key.toUpperCase())}</text><text x="${x + 22}" y="${statY + 64}" fill="${BRAG_PALETTE.cream}" font-family="${BRAG_PALETTE.fontMono}" font-size="26" font-weight="700">${escapeXml(cell.val)}</text>`
        }),
      ].join('\n  ')
    : ''

  const footerY = includeStats ? 608 : 468

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="${BRAG_PALETTE.bg}"/>
  <rect x="44" y="44" width="${width - 88}" height="${height - 88}" rx="20" fill="${BRAG_PALETTE.card}" stroke="${BRAG_PALETTE.lineStrong}" stroke-width="1"/>
  <circle cx="104" cy="102" r="16" fill="${BRAG_PALETTE.elevated}" stroke="${BRAG_PALETTE.line}" stroke-width="1"/>
  <rect x="95" y="96" width="18" height="12" rx="6" fill="${BRAG_PALETTE.cream}"/>
  <circle cx="101" cy="102" r="2" fill="${BRAG_PALETTE.navy}"/>
  <circle cx="107" cy="102" r="2" fill="${BRAG_PALETTE.navy}"/>
  <text x="132" y="109" fill="${BRAG_PALETTE.text}" font-family="${BRAG_PALETTE.fontSans}" font-size="24" font-weight="800" letter-spacing="-0.6">Moch</text>
  <rect x="210" y="84" width="128" height="34" rx="17" fill="${BRAG_PALETTE.elevated}" stroke="${BRAG_PALETTE.line}" stroke-width="1"/>
  <text x="274" y="106" text-anchor="middle" fill="${BRAG_PALETTE.dim}" font-family="${BRAG_PALETTE.fontSans}" font-size="14" font-weight="700">${thinker}</text>
  <rect x="${width - 252}" y="84" width="160" height="34" rx="17" fill="${BRAG_PALETTE.greenTint}"/>
  <circle cx="${width - 230}" cy="101" r="5" fill="${BRAG_PALETTE.green}"/>
  <text x="${width - 216}" y="106" fill="${BRAG_PALETTE.green}" font-family="${BRAG_PALETTE.fontSans}" font-size="14" font-weight="700">${onPhone}</text>
  <line x1="92" y1="142" x2="${width - 92}" y2="142" stroke="${BRAG_PALETTE.line}" stroke-width="1"/>
  <text x="${excerptX}" y="206" text-anchor="${textAnchor}"${textDir} fill="${BRAG_PALETTE.cream}" font-family="${BRAG_PALETTE.fontSans}" font-size="28" font-weight="600">${excerptTspans}</text>
  ${statsMarkup}
  <line x1="92" y1="${footerY - 26}" x2="${width - 92}" y2="${footerY - 26}" stroke="${BRAG_PALETTE.line}" stroke-width="1"/>
  <rect x="92" y="${footerY - 12}" width="112" height="28" rx="14" fill="${BRAG_PALETTE.accent}"/>
  <text x="148" y="${footerY + 7}" text-anchor="middle" fill="${BRAG_PALETTE.onAccent}" font-family="${BRAG_PALETTE.fontSans}" font-size="12" font-weight="800" letter-spacing="0.8">LOCAL-FIRST</text>
  <text x="220" y="${footerY + 7}" fill="${BRAG_PALETTE.dim}" font-family="${BRAG_PALETTE.fontSans}" font-size="15" font-weight="600">${footer}</text>
  <text x="${width - 92}" y="${footerY + 7}" text-anchor="end" fill="${BRAG_PALETTE.faint}" font-family="${BRAG_PALETTE.fontMono}" font-size="14">v${version}</text>
</svg>`
}
