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
// Optional quote before the key name (JSON: `"api_key": "..."`), optional quote
// around the separator/value, and both `:` and `=` assignment forms. The value
// character class excludes quotes so a closing JSON quote is preserved.
const KEY_ASSIGN_RE = /(["']?)\b(api[_-]?key|access[_-]?token|secret|password)\b(["']?)(\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/=-]{6,})(["']?)/gi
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
// Local path roots: POSIX absolute dirs (incl. Android shared storage), file://
// URI prefixes, ~/ home shorthand, and Windows drive/device paths. The
// leading-delimiter class deliberately excludes ":" so the "https:" scheme
// prefix never matches a POSIX root; ":" is allowed *inside* a path/URI body so
// a Windows drive form like file:///C:/Users/... is consumed as one path.
const POSIX_PATH_RE = /(^|[\s"'`(=])(\/(?:data|home|root|Users|mnt|storage|sdcard|sdcard0|var|opt|etc|tmp|proc|srv)(?:\/[^\s"'`),;\]>*]*[^\s"'`),;\]>.]|\/[^\s"'`),;\]>.]|\/)?)/g
const FILE_URI_PATH_RE = /(^|[\s"'`(=])((?:file:\/\/\/|~\/)[^\s"'`),;\]>*?]+)/gi
const WIN_PATH_RE = /(^|[\s"'`(=])([A-Za-z]:\\(?:[^\s"'`),;:\]>*]*[^\s"'`),;:\]>.]|[^\s"'`),;:\]>.]))/g
const WIN_DEVICE_PATH_RE = /(^|[\s"'`(=])((?:\\\\[.?]\\|\\\\\?\\)[^\s"'`),;:\]>*?]+)/g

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

    out = out.replace(
      KEY_ASSIGN_RE,
      (_m, openQ: string, key: string, keyCloseQ: string, sep: string, valOpenQ: string, _val: string, valCloseQ: string) => {
        redactedCount++
        return `${openQ}${key}${keyCloseQ}${sep}${valOpenQ}[redacted]${valCloseQ}`
      },
    )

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

    out = out.replace(FILE_URI_PATH_RE, (_m, lead: string) => {
      redactedCount++
      return `${lead}[path]`
    })

    out = out.replace(WIN_PATH_RE, (_m, lead: string) => {
      redactedCount++
      return `${lead}[path]`
    })

    out = out.replace(WIN_DEVICE_PATH_RE, (_m, lead: string) => {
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

/**
 * Grapheme-aware segmentation that keeps surrogate pairs (emoji, astral CJK)
 * and combining marks intact. Intl.Segmenter is available in Hermes/Node 18+;
 * the regex fallback covers runtimes without it.
 */
const GRAPHEME_RE = /\P{M}\p{M}*|[\s\S]/gu
let segmenter: { segment: (s: string) => Iterable<{ segment: string }> } | null = null
try {
  const IntlCtor = (globalThis as { Intl?: { Segmenter?: new (locales?: string, opts?: { granularity: string }) => { segment: (s: string) => Iterable<{ segment: string }> } } }).Intl
  if (IntlCtor?.Segmenter) segmenter = new IntlCtor.Segmenter(undefined, { granularity: 'grapheme' })
} catch {
  segmenter = null
}

function graphemes(s: string): string[] {
  if (segmenter) return Array.from(segmenter.segment(s), (part) => part.segment)
  return s.match(GRAPHEME_RE) ?? Array.from(s)
}

/**
 * Visual width in half-width columns. CJK/fullwidth glyphs and emoji occupy
 * roughly two Latin columns; combining marks and zero-width joiners add none.
 * This is an approximation tuned for card wrapping, not a font shaper.
 */
function graphemeWidth(g: string): number {
  if (/[\u200B-\u200D\uFE00-\uFE0F]/u.test(g)) return 0
  const cp = g.codePointAt(0) ?? 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || // CJK radicals .. Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK Compatibility Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || // emoji & symbols
    (cp >= 0x20000 && cp <= 0x3fffd) // astral CJK / emoji
  ) {
    return 2
  }
  return 1
}

function visualWidth(s: string): number {
  let w = 0
  for (const g of graphemes(s)) w += graphemeWidth(g)
  return w
}

/**
 * Split a long no-whitespace run (CJK paragraph, long token, emoji sequence)
 * into chunks that each fit `budget` visual columns. Grapheme boundaries only,
 * so surrogate pairs and combining sequences are never split.
 */
function splitLongRun(run: string, budget: number): string[] {
  const chars = graphemes(run)
  const chunks: string[] = []
  let line = ''
  let width = 0
  for (const g of chars) {
    const gw = graphemeWidth(g)
    if (line && width + gw > budget) {
      chunks.push(line)
      line = g
      width = gw
    } else {
      line += g
      width += gw
    }
  }
  if (line) chunks.push(line)
  return chunks
}

export function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').trim()
  if (!cleaned) return ['']

  // Greedily pack every paragraph into visual-width-bounded lines. Long
  // whitespace-free runs (CJK paragraphs, long tokens, emoji) are chunked at
  // grapheme boundaries so they wrap instead of overflowing the card.
  const packed: string[] = []
  const paragraphs = cleaned.split(/\n+/)

  for (const para of paragraphs) {
    const rawWords = para.trim().split(/\s+/).filter(Boolean)
    if (!rawWords.length) continue

    // Expand over-long words into pre-chunked pieces that each fit the budget.
    const pieces: string[] = []
    for (const w of rawWords) {
      if (visualWidth(w) <= maxChars) pieces.push(w)
      else pieces.push(...splitLongRun(w, maxChars))
    }

    let current = ''
    for (const piece of pieces) {
      const candidate = current ? `${current} ${piece}` : piece
      if (visualWidth(candidate) <= maxChars) {
        current = candidate
        continue
      }
      if (current) packed.push(current)
      // piece is already chunked to <= maxChars; if it still overruns (defensive),
      // split it again rather than emitting an over-width line.
      if (visualWidth(piece) > maxChars) {
        const chunks = splitLongRun(piece, maxChars)
        for (let i = 0; i < chunks.length - 1; i++) packed.push(chunks[i])
        current = chunks[chunks.length - 1] ?? ''
      } else {
        current = piece
      }
    }
    if (current) packed.push(current)
  }

  if (!packed.length) return ['']

  if (packed.length <= maxLines) return packed

  // More lines than the card can show: keep the first maxLines and ellipsize
  // the last visible one.
  const visible = packed.slice(0, maxLines)
  visible[maxLines - 1] = truncateLine(visible[maxLines - 1], maxChars)
  return visible
}

function truncateLine(line: string, maxChars: number): string {
  const trimmed = line.replace(/[….,;:\s]+$/, '')
  if (visualWidth(trimmed) >= maxChars) {
    // Slice by graphemes/visual width, not UTF-16 code units, and reserve one
    // column for the ellipsis so the result stays within budget.
    const budget = maxChars - 1
    const chars = graphemes(trimmed)
    let w = 0
    let end = 0
    for (const g of chars) {
      const gw = graphemeWidth(g)
      if (w + gw > budget) break
      w += gw
      end += g.length
    }
    return trimmed.slice(0, end) + '…'
  }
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
 * Card excerpt layout metrics (SVG user units). The 1080-wide canvas has
 * 92-unit side insets, so the body text measure is 896 units; at the 28px body
 * font a fullwidth CJK glyph advances ~28 units, giving ~32 CJK glyphs/line.
 * The wrap budget is expressed in half-width visual columns (CJK = 2), so 52
 * columns (~26 CJK glyphs) stays safely inside the measure.
 */
export const BRAG_CARD_LAYOUT = {
  width: 1080,
  sideInset: 92,
  bodyFontSize: 28,
  wrapColumnsLtr: 52,
  wrapColumnsRtl: 46,
  maxLines: 6,
} as const

/** Inner text measure in SVG user units. */
export function bragCardTextWidth(): number {
  return BRAG_CARD_LAYOUT.width - BRAG_CARD_LAYOUT.sideInset * 2
}

/** Wrap excerpt text using the real card metrics; exported for regression tests. */
export function wrapBragExcerpt(text: string, isRtl = false): string[] {
  return wrapLines(
    text,
    isRtl ? BRAG_CARD_LAYOUT.wrapColumnsRtl : BRAG_CARD_LAYOUT.wrapColumnsLtr,
    BRAG_CARD_LAYOUT.maxLines,
  )
}

/**
 * Render a dependency-free SVG card strictly using DESIGN.md tokens
 * (#0a0813 ground, #151220 surface, #f6ece1 cream, single #f79236 stamp,
 * #4ade80 mint "On this phone" dot, system fonts, no emojis, no remote assets).
 */
export function buildBragCardSvg(input: BragCardInput): string {
  const width = BRAG_CARD_LAYOUT.width
  const includeStats = input.includeStats !== false
  const height = includeStats ? 660 : 520
  const isRtl = input.locale === 'ar'
  const onPhone = escapeXml(input.onPhoneLabel ?? 'On this phone')
  const thinker = escapeXml(input.thinkerLabel)
  const almanacLabel = escapeXml((input.almanacLabel ?? 'Mochi Almanac').toUpperCase())
  const version = escapeXml(input.versionLabel ?? BRAG_APP_VERSION)
  const footer = escapeXml(input.footerLine ?? `${BRAG_SITE_HOST}`)
  const labels = input.statsLabels ?? DEFAULT_STATS_LABELS

  const lines = wrapBragExcerpt(input.excerpt, isRtl)
  const excerptX = isRtl ? width - BRAG_CARD_LAYOUT.sideInset : BRAG_CARD_LAYOUT.sideInset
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
