/**
 * OpenCode turn-error formatter — pure, no RN imports so
 * `scripts/test-oc-turn.ts` can pin every nested/JSON shape.
 *
 * The SSE `session.execution.failed` payload carries raw provider errors that
 * are frequently nested JSON strings (response bodies inside an API error
 * inside another string). Rendering the tail of `JSON.stringify` showed users
 * garbled escape sequences like `\"retryAfterMs\":4431000}` cut mid-word.
 * Walk the payload for the human message + retry hint instead.
 */

export interface ParsedOcTurnError {
  message: string
  freeLimit: boolean
  retryAfterMs?: number
}

function tryParseJson(text: string): unknown {
  const t = text.trim()
  if (!t) return null
  const looksJson =
    (t.startsWith('{') && t.endsWith('}')) ||
    (t.startsWith('[') && t.endsWith(']')) ||
    (t.startsWith('"') && t.endsWith('"'))
  if (!looksJson) return null
  try {
    return JSON.parse(t)
  } catch {}
  // A stringified JSON value nested once more may arrive escaped. Try one
  // unescape pass before giving up.
  const unescaped = t.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  if (unescaped !== t) {
    try {
      return JSON.parse(unescaped)
    } catch {}
    const m = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(unescaped)
    if (m) {
      try {
        return JSON.parse(`"${m[1]}"`)
      } catch {}
    }
  }
  return null
}

function cleanCandidate(raw: string): string {
  let t = raw.trim()
  if (!t) return ''
  // A quoted JSON string decodes to its contents.
  if (t.startsWith('"') && t.endsWith('"')) {
    const parsed = tryParseJson(t)
    if (typeof parsed === 'string') t = parsed.trim()
  }
  t = t.replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\\t/g, ' ').replace(/\s+/g, ' ').trim()
  if (!t) return ''
  if (/^https?:\/\/\S+$/i.test(t)) return ''
  // Raw JSON blobs are not a human message.
  if (/^[\[{]/.test(t) && /"\w+"\s*:/.test(t)) return ''
  return t
}

const PRIORITY_KEYS: Record<string, number> = {
  message: 5,
  detail: 5,
  reason: 4,
  error: 4,
  description: 3,
  responsebody: 3,
  body: 2,
  data: 1,
}

interface Acc {
  candidates: { text: string; priority: number }[]
  rawStrings: string[]
  retryAfterMs?: number
}

function walkError(value: unknown, keyHint: string, acc: Acc, depth: number, seen: WeakSet<object>): void {
  if (depth > 8 || value === null || value === undefined) return
  if (typeof value === 'string') {
    acc.rawStrings.push(value)
    const retryMatch = /"retryAfterMs"\s*:\s*(\d+)/.exec(value)
    if (retryMatch && acc.retryAfterMs === undefined) {
      const n = Number(retryMatch[1])
      if (Number.isFinite(n) && n > 0) acc.retryAfterMs = n
    }
    const parsed = tryParseJson(value)
    if (parsed !== null && typeof parsed === 'object') {
      walkError(parsed, keyHint, acc, depth + 1, seen)
      return
    }
    const cleaned = cleanCandidate(value)
    if (cleaned) {
      const priority = PRIORITY_KEYS[keyHint.toLowerCase()] ?? 0
      acc.candidates.push({ text: cleaned, priority })
    }
    return
  }
  if (typeof value === 'number') {
    if (/retry.?after.?ms/i.test(keyHint) && Number.isFinite(value) && value > 0) {
      acc.retryAfterMs = value
    }
    return
  }
  if (typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) walkError(item, keyHint, acc, depth + 1, seen)
    return
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    walkError(v, k, acc, depth + 1, seen)
  }
}

/** Format a retry delay (ms) as a compact localized-friendly wait. */
export function formatOcRetryWait(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const totalSec = Math.max(0, Math.ceil(ms / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const totalMin = Math.ceil(totalSec / 60)
  if (totalMin < 60) return `${totalMin} min`
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return m ? `${h}h ${m}m` : `${h}h`
}

/** Inspect a raw OpenCode turn-error payload. Never throws. */
export function parseOcTurnError(raw: unknown): ParsedOcTurnError {
  const acc: Acc = { candidates: [], rawStrings: [] }
  walkError(raw, '', acc, 0, new WeakSet<object>())
  if (raw !== null && raw !== undefined && typeof raw !== 'object') {
    acc.rawStrings.push(typeof raw === 'string' ? raw : String(raw))
  }
  const combined = acc.rawStrings.join('\n')
  const freeLimit =
    /free[-_ ]?limit|utm_campaign=free-limit|subscribe to opencode go|opencode\.ai\/go/i.test(combined)
  const retryAfterMs = acc.retryAfterMs
  if (freeLimit) {
    const wait = retryAfterMs ? formatOcRetryWait(retryAfterMs) : ''
    return {
      message: `OpenCode's free limit was reached${wait ? ` — try again in ${wait}` : ''}. Wait for the cooldown, or subscribe to OpenCode Go / use another provider to continue now.`,
      freeLimit: true,
      ...(retryAfterMs ? { retryAfterMs } : {}),
    }
  }
  let best = ''
  let bestScore = -1
  for (const c of acc.candidates) {
    const score = c.priority * 1000 + Math.min(c.text.length, 900)
    if (score > bestScore) {
      bestScore = score
      best = c.text
    }
  }
  if (!best) {
    if (typeof raw === 'string') best = cleanCandidate(raw)
    if (!best) best = 'The turn failed'
  }
  return { message: best.slice(0, 900), freeLimit: false, ...(retryAfterMs ? { retryAfterMs } : {}) }
}

/** One-line user-facing error message for a failed OpenCode turn. */
export function describeOcTurnError(raw: unknown): string {
  return parseOcTurnError(raw).message
}
