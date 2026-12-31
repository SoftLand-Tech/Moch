/**
 * Interactive terminal core — node-safe pure logic + a thin controller.
 *
 * Same contract as shareIn.ts: no react-native imports at module scope, the
 * native bridge loads lazily behind an injectable seam, so
 * scripts/test-terminal.ts runs this in plain node with fakes.
 *
 * v1 renders in React Native (stripped ANSI); the xterm WebView upgrade swaps
 * only the renderer — this controller's byte flow (base64 chunks in, text or
 * raw chunks out) stays unchanged.
 */

/** Raw bytes the shell understands (sent as-is, base64'd at the edge). */
export const TERM_KEYS = {
  ENTER: '\r',
  TAB: '\t',
  ESC: '\x1b',
  CTRL_C: '\x03',
  CTRL_D: '\x04',
  UP: '\x1b[A',
  DOWN: '\x1b[B',
  LEFT: '\x1b[D',
  RIGHT: '\x1b[C',
  HOME: '\x1b[H',
  END: '\x1b[F',
  PGUP: '\x1b[5~',
  PGDN: '\x1b[6~',
} as const

/** Ctrl+arrow/readline sequences (CSI 1;5~… — the modifier form terminals send). */
export const TERM_CTRL_KEYS = {
  UP: '\x1b[1;5A',
  DOWN: '\x1b[1;5B',
  LEFT: '\x1b[1;5D',
  RIGHT: '\x1b[1;5C',
  HOME: '\x1b[1;5H',
  END: '\x1b[1;5F',
} as const

export const TERM_DRAIN_MS = 120
/** Poll cadence while the terminal screen is mounted (BUG-098: 120ms is most of the keystroke-to-photon floor). */
export const TERM_DRAIN_FAST_MS = 50
/** Bytes of base64 the drain loop pulls per tick before yielding. */
export const TERM_TICK_CHUNK_CAP = 40
/** Cap of the RAW replay bank in base64 chars (~196KB of PTY bytes) — refills a freshly reloaded xterm. */
export const TERM_RAW_BANK_B64_CAP = 262_144

// ── Composer field mapping (BUG-095) ────────────────────────────────────────

/**
 * The hidden composer field is NEVER empty: its value is a zero-width
 * space + the logical text. GBoard deletes via
 * InputConnection.deleteSurroundingText, which produces NO onChangeText
 * on a truly empty field — the classic dead backspace after Enter. With
 * the sentinel there is always one deletable char, so every backspace
 * produces a change event; the sentinel itself is never sent to the PTY
 * (bytes are only ever derived here).
 */
export const FIELD_SENTINEL = '\u200b'

export type FieldChange =
  | { type: 'append'; text: string } // forward text
  | { type: 'delete'; count: number } // forward count DELs
  | { type: 'rewrite'; count: number; text: string } // forward count DELs + text
  | { type: 'noop' } // no PTY bytes, logical text unchanged
  | { type: 'resync' } // IME dropped the sentinel / stale composing: send NOTHING, restore field

export function mapFieldChange(prevLogical: string, raw: string): FieldChange {
  if (raw.startsWith(FIELD_SENTINEL)) {
    const next = raw.slice(1)
    if (next === prevLogical) return { type: 'noop' }
    if (next.startsWith(prevLogical)) return { type: 'append', text: next.slice(prevLogical.length) }
    if (prevLogical.startsWith(next)) return { type: 'delete', count: prevLogical.length - next.length }
    return { type: 'rewrite', count: prevLogical.length, text: next }
  }
  // Sentinel gone: the IME deleted it (backspace past field start) — but
  // only trust that when the field came back EMPTY. Anything else is an
  // IME rewriting the field without the sentinel (hostile autocorrect);
  // re-anchor silently rather than guess bytes.
  if (raw === '' && prevLogical === '') return { type: 'delete', count: 1 }
  return { type: 'resync' }
}

export interface FieldState {
  /** Logical composer text (sentinel excluded). */
  logical: string
  /** Backspace key events sent to the PTY that are awaiting their change event. */
  pendingKeys: number
}

/**
 * Pure composer state machine (BUG-095): maps one onChangeText payload
 * against the previous field state, pairing the change with any key-event
 * DEL already sent (Android dispatches onKeyPress BEFORE the text change,
 * so empty-field backspaces legitimately produce both channels — pairing
 * by counting keeps exactly one DEL per press without wall-clock windows).
 * Any non-delete change invalidates pending pairs.
 */
export function applyFieldChange(prev: FieldState, raw: string): { bytes: string; next: FieldState } {
  const r = mapFieldChange(prev.logical, raw)
  let logical = prev.logical
  let bytes = ''
  let pendingKeys = prev.pendingKeys
  switch (r.type) {
    case 'append':
      logical = prev.logical + r.text
      bytes = r.text
      pendingKeys = 0
      break
    case 'delete':
      logical = prev.logical.slice(0, Math.max(0, prev.logical.length - r.count))
      if (pendingKeys > 0) {
        pendingKeys -= 1
      } else {
        bytes = '\x7f'.repeat(r.count)
      }
      break
    case 'rewrite':
      logical = r.text
      bytes = (pendingKeys > 0 ? '' : '\x7f'.repeat(r.count)) + r.text
      if (pendingKeys > 0) pendingKeys -= 1
      break
    case 'noop':
    case 'resync':
      pendingKeys = 0
      break
  }
  return { bytes, next: { logical, pendingKeys } }
}

// ── base64 (dependency-free: node Buffer AND Hermes-safe) ───────────────────

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function b64encodeText(s: string): string {
  const bytes: number[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) bytes.push(c)
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
  }
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0
    const b = i + 1 < bytes.length ? bytes[i + 1] : -1
    const c = i + 2 < bytes.length ? bytes[i + 2] : -1
    const n = (a << 16) | ((b < 0 ? 0 : b) << 8) | (c < 0 ? 0 : c)
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (b < 0 ? '=' : B64[(n >> 6) & 63]) + (c < 0 ? '=' : B64[n & 63])
  }
  return out
}

const B64_REV: Record<string, number> = (() => {
  const map: Record<string, number> = {}
  for (let i = 0; i < B64.length; i++) map[B64[i] ?? ''] = i
  return map
})()

function utf8BytesToString(bytes: number[]): string {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
  }
  let out = ''
  let i = 0
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0
    if (b0 < 0x80) {
      out += String.fromCharCode(b0)
      i += 1
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      const b1 = bytes[i + 1] ?? 0
      if ((b1 & 0xc0) === 0x80) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f))
        i += 2
      } else {
        i += 1
      }
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      const b1 = bytes[i + 1] ?? 0
      const b2 = bytes[i + 2] ?? 0
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f))
        i += 3
      } else {
        i += 1
      }
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const b1 = bytes[i + 1] ?? 0
      const b2 = bytes[i + 2] ?? 0
      const b3 = bytes[i + 3] ?? 0
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
        const cp = (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff))
        i += 4
      } else {
        i += 1
      }
    } else {
      i += 1
    }
  }
  return out
}

/**
 * Dependency-free base64 → UTF-8 decoder (Hermes + plain Node safe).
 * Decodes chunk-friendly concatenated padded blocks as well as single blocks.
 */
export function b64decodeText(b64: string): string {
  if (!b64) return ''
  const bytes: number[] = []
  let buf = 0
  let bits = 0
  for (let i = 0; i < b64.length; i++) {
    const ch = b64[i] ?? ''
    if (ch === '=') {
      // Bank entries concatenate independently padded base64 chunks; drop
      // leftover partial padding bits cleanly before the next chunk starts.
      bits = 0
      buf = 0
      continue
    }
    const v = B64_REV[ch]
    if (v === undefined) continue
    buf = (buf << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((buf >> bits) & 0xff)
    }
  }
  return utf8BytesToString(bytes)
}

/**
 * Slice up to `maxB64Chars` from the END of a base64 bank on a 4-char boundary
 * and decode it to UTF-8 text.
 */
export function decodeB64Tail(b64: string, maxB64Chars: number): string {
  if (!b64 || maxB64Chars <= 0) return ''
  if (b64.length <= maxB64Chars) return b64decodeText(b64)
  let cut = b64.length - maxB64Chars
  cut += (4 - (cut % 4)) % 4
  return b64decodeText(b64.slice(cut))
}

// ── ANSI stripping & tail extraction ("Ask Moch" seam) ───────────────────────

export const TERM_TAIL_MAX_LINES = 40
export const TERM_TAIL_MAX_CHARS = 4000
/** Cap of base64 chars inspected when scanning live output for local servers (~24KB raw). */
export const TERM_SERVER_SCAN_B64_CAP = 32_768

/**
 * Strip ANSI escape sequences (CSI, OSC, DCS/PM/APC, 2-byte ESC), collapse
 * carriage-return progress overwrites and backspaces, and drop leftover C0
 * control bytes while keeping `\n` and `\t`.
 */
export function stripAnsi(raw: string): string {
  if (!raw) return ''
  const cleaned = raw
    // OSC (BEL or ST terminated), including OSC-8 hyperlinks and window titles
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|\x9c)?/g, '')
    // DCS / SOS / PM / APC strings
    .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c)/g, '')
    // CSI sequences (colors, cursor moves, bracketed paste markers, etc.)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // Two-byte ESC sequences
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n/g, '\n')

  const lines = cleaned.split('\n').map((line) => {
    let cur = line
    if (cur.includes('\r')) {
      const segs = cur.split('\r')
      cur = ''
      for (let i = segs.length - 1; i >= 0; i--) {
        if ((segs[i] ?? '') !== '') {
          cur = segs[i] ?? ''
          break
        }
      }
    }
    if (cur.includes('\x08')) {
      const chars: string[] = []
      for (let i = 0; i < cur.length; i++) {
        const ch = cur[i] ?? ''
        if (ch === '\x08') chars.pop()
        else chars.push(ch)
      }
      cur = chars.join('')
    }
    return cur.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  })

  return lines.join('\n')
}

/**
 * Extract a clean, capped plain-text tail from raw PTY output: strips ANSI
 * codes, trims trailing blank lines, keeps the last `maxLines` (default 40),
 * and caps the result to the final `maxChars` (default 4000).
 */
export function extractTerminalTail(
  raw: string,
  opts: { maxLines?: number; maxChars?: number } = {},
): string {
  const maxLines = Math.max(1, opts.maxLines ?? TERM_TAIL_MAX_LINES)
  const maxChars = Math.max(1, opts.maxChars ?? TERM_TAIL_MAX_CHARS)
  const lines = stripAnsi(raw).split('\n')
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop()
  let start = 0
  while (start < lines.length && (lines[start] ?? '').trim() === '') start++
  const kept = lines.slice(Math.max(start, lines.length - maxLines))
  let out = kept.join('\n').trimEnd()
  if (out.length > maxChars) out = out.slice(out.length - maxChars)
  return out.replace(/^\n+/, '')
}

/** Model-facing prompt seeded into the Chat composer by the "Ask Moch" pill. */
export function buildAskMochTerminalPrompt(tail: string, cwd?: string | null): string {
  const scope = cwd ? ` (in ${cwd})` : ''
  return `Help me inspect and fix any issue in this terminal output${scope}:\n\n\`\`\`\n${tail}\n\`\`\``
}

/** Model-facing prompt seeded into the Chat composer when tapping a path/traceback. */
export function buildAskMochPathPrompt(ref: TerminalPathRef, tail: string, cwd?: string | null): string {
  const loc = formatTerminalPathRef(ref)
  const scope = cwd ? ` (in ${cwd})` : ''
  const head = `Help me fix the issue at ${loc}${scope}.`
  if (!tail) return head
  return `${head}\n\nRecent terminal output:\n\`\`\`\n${tail}\n\`\`\``
}

/**
 * Composer draft character cap shared with drafts.ts (`setDraft` slices to
 * 8000). Kept local so the terminal seam can budget a merge before writing.
 */
export const ASK_MOCH_DRAFT_CAP = 8000
const ASK_MOCH_SEPARATOR = '\n\n'

export interface AskMochDraftMerge {
  /** Text to persist + navigate with (always ≤ cap, existing text preserved). */
  merged: string
  /**
   * True when the prompt had to be truncated (or could not be appended at
   * all) to protect an existing draft. The caller can surface a notice.
   */
  truncated: boolean
}

/**
 * Merge an Ask Moch prompt into the chat's existing composer draft WITHOUT
 * ever silently discarding unsent user text.
 *
 *  - empty draft: the prompt (truncated to the cap only if the prompt itself
 *    is overlong);
 *  - existing draft + separator + prompt fits: appended with a blank line;
 *  - it does not fit: the existing draft is kept verbatim and the prompt is
 *    truncated to the remaining room after the separator; if there is not
 *    even room for the separator (draft already at the cap), the existing
 *    draft is returned untouched and the prompt is not appended.
 */
export function mergeAskMochDraft(
  existing: string | null | undefined,
  prompt: string,
  cap: number = ASK_MOCH_DRAFT_CAP,
): AskMochDraftMerge {
  const draft = existing ?? ''
  if (!draft) {
    return prompt.length <= cap
      ? { merged: prompt, truncated: false }
      : { merged: prompt.slice(0, cap), truncated: true }
  }

  const roomForAppend = cap - draft.length
  // No room for even one separator char: leave the existing draft intact.
  if (roomForAppend <= ASK_MOCH_SEPARATOR.length) {
    return { merged: draft, truncated: true }
  }

  const appendBudget = roomForAppend - ASK_MOCH_SEPARATOR.length
  if (prompt.length <= appendBudget) {
    return { merged: `${draft}${ASK_MOCH_SEPARATOR}${prompt}`, truncated: false }
  }

  if (appendBudget <= 0) {
    return { merged: draft, truncated: true }
  }

  return {
    merged: `${draft}${ASK_MOCH_SEPARATOR}${prompt.slice(0, appendBudget)}`,
    truncated: true,
  }
}

// ── URL & error-path hit-test for the link seam (BUG-135 + S3) ───────────────

/**
 * Matches one URL inside a line of terminal text: http(s)://, www., or bare
 * localhost / 127.0.0.1 / 0.0.0.0 with an explicit :PORT and optional path.
 *
 * NOTE: an INLINE COPY of this regex (+ normalizeTerminalUrl + path/traceback
 * matchers) lives in the xterm asset (android/app/src/main/assets/term/index.html,
 * window.__linkAt) — that asset is deliberately self-contained, no imports.
 * Keep the two in sync; these unit tests cover only the TS copy.
 */
export const TERM_URL_RE =
  /\b(?:https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+|(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{1,5}(?:[/?#][^\s<>"'`]*)?)/i

/** Matches a local dev server URL (bare or http/https) inside ANSI-stripped output. */
const TERM_LOCAL_SERVER_RE =
  /(?:(https?:\/\/))?(localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})([/?#][^\s<>"'`]*)?/gi

/** Python traceback file line, e.g. `File "app.py", line 12`. */
export const TERM_TRACEBACK_RE = /File\s+["']([^"'\r\n]+)["'],\s+line\s+(\d+)/g

/** Colon-delimited file location, e.g. `src/foo.ts:42:5` or `app.py:18`. */
export const TERM_PATH_RE =
  /(?:\.{0,2}\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z][A-Za-z0-9]{0,10}:(\d+)(?::(\d+))?/g

/** Trailing sentence punctuation that never belongs to a URL. */
const URL_TRAIL_PUNCT = '.,;:!?'

function countChar(s: string, ch: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) if (s[i] === ch) n++
  return n
}

function isValidPort(raw: string): boolean {
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 && n <= 65535
}

/** Reject bare local matches inside larger hostnames (`foo.localhost:3000`) or non-http schemes (`ftp://localhost:3000`). */
function isBareLocalPrefixOk(line: string, start: number): boolean {
  if (start === 0) return true
  const prev = line[start - 1] ?? ''
  if (/[.\w]/.test(prev)) return false
  if (line.slice(Math.max(0, start - 3), start) === '://') return false
  return true
}

/**
 * Sanitize one raw URL match into something loadable: trim wrapping angle
 * brackets and trailing sentence punctuation (a trailing ")" only belongs
 * to the URL when a "(" inside it opened the paren), promote www. →
 * https://, promote bare `localhost:PORT` / `127.0.0.1:PORT` / `0.0.0.0:PORT`
 * → `http://127.0.0.1:PORT`, rewrite `http://localhost:PORT` and
 * `http(s)://0.0.0.0:PORT` hosts to `127.0.0.1`, validate ports (1..65535),
 * and require an http(s) scheme (case-insensitive). Returns null when the
 * result is not a valid web URL — callers then treat the tap as a miss.
 */
export function normalizeTerminalUrl(raw: string): string | null {
  let u = raw.trim()
  if (u.startsWith('<') && u.endsWith('>') && u.length > 1) u = u.slice(1, -1)
  while (u !== '' && URL_TRAIL_PUNCT.includes(u[u.length - 1] ?? '')) u = u.slice(0, -1)
  while (u.endsWith(')') && countChar(u, '(') < countChar(u, ')')) u = u.slice(0, -1)
  if (/^www\./i.test(u)) u = `https://${u}`

  const bareLocal = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})([/?#].*)?$/i.exec(u)
  if (bareLocal) {
    const port = bareLocal[1] ?? ''
    if (!isValidPort(port)) return null
    return `http://127.0.0.1:${port}${bareLocal[2] ?? ''}`
  }

  const schemeLocal = /^(https?:\/\/)(localhost|0\.0\.0\.0):(\d{1,5})([/?#].*)?$/i.exec(u)
  if (schemeLocal) {
    const scheme = (schemeLocal[1] ?? '').toLowerCase()
    const host = (schemeLocal[2] ?? '').toLowerCase()
    const port = schemeLocal[3] ?? ''
    const rest = schemeLocal[4] ?? ''
    if (!isValidPort(port)) return null
    // Always map 0.0.0.0 → 127.0.0.1 (never directly routable on Android);
    // map http://localhost → http://127.0.0.1 to avoid IPv6 ::1 mismatches.
    if (host === '0.0.0.0' || scheme === 'http://') {
      return `${scheme}127.0.0.1:${port}${rest}`
    }
    return `${scheme}${host}:${port}${rest}`
  }

  const schemeLoopback = /^(https?:\/\/)127\.0\.0\.1:(\d{1,5})([/?#].*)?$/i.exec(u)
  if (schemeLoopback) {
    const port = schemeLoopback[2] ?? ''
    if (!isValidPort(port)) return null
  }

  return /^https?:\/\//i.test(u) ? u : null
}

/**
 * Pure hit-test behind the Terminal screen's tap arbitration (BUG-135):
 * does string column `col` of `line` fall inside a URL match? Returns the
 * sanitized URL, or null for "no link here → check paths / re-focus IME".
 * Columns are STRING indices (translateToString coordinates); a wide glyph
 * spans two cells but one index, so columns after the first wide glyph on
 * a line skew — URLs before it hit exactly.
 */
export function findTerminalUrlAt(line: string, col: number): string | null {
  let off = 0
  while (off < line.length) {
    const m = TERM_URL_RE.exec(line.slice(off))
    if (!m || m[0] === '') return null
    const start = off + m.index
    const end = start + m[0].length
    const isBareLocal = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0):/i.test(m[0])
    if (isBareLocal && !isBareLocalPrefixOk(line, start)) {
      off = end
      continue
    }
    if (start > col) return null
    if (col < end) return normalizeTerminalUrl(m[0])
    off = end
  }
  return null
}

export interface LocalServerUrl {
  url: string
  port: number
}

/**
 * Scan terminal output (raw PTY or plain text) for local server URLs
 * (`localhost:PORT`, `127.0.0.1:PORT`, `0.0.0.0:PORT`, bare or with http/https)
 * and return the most recent valid normalized entry, or null when none exist.
 * ANSI escapes are stripped first so Vite-style split bold ports still match.
 */
export function findLatestLocalServer(raw: string): LocalServerUrl | null {
  if (!raw) return null
  const text = stripAnsi(raw)
  const re = new RegExp(TERM_LOCAL_SERVER_RE.source, 'gi')
  let latest: LocalServerUrl | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const full = m[0]
    const hasScheme = !!m[1]
    const portStr = m[3] ?? ''
    if (!hasScheme && !isBareLocalPrefixOk(text, m.index)) continue
    if (!isValidPort(portStr)) continue
    const normalized = normalizeTerminalUrl(full)
    if (!normalized) continue
    latest = { url: normalized, port: Number(portStr) }
  }
  return latest
}

export interface TerminalPathRef {
  path: string
  line: number
  col?: number
  raw: string
}

export function formatTerminalPathRef(ref: TerminalPathRef): string {
  return ref.col !== undefined ? `${ref.path}:${ref.line}:${ref.col}` : `${ref.path}:${ref.line}`
}

/**
 * Hit-test string column `col` of `line` for a tappable traceback or file:line
 * reference (e.g. `src/foo.ts:42:5`, `app.py:18`, `File "app.py", line 12`).
 */
export function findTerminalPathAt(line: string, col: number): TerminalPathRef | null {
  if (!line || col < 0 || col >= line.length) return null

  const tbRe = new RegExp(TERM_TRACEBACK_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = tbRe.exec(line)) !== null) {
    const start = m.index
    const end = start + m[0].length
    if (col >= start && col < end) {
      const filePath = (m[1] ?? '').trim()
      const lineNum = Number(m[2])
      if (!filePath || !Number.isInteger(lineNum) || lineNum < 1) continue
      return { path: filePath, line: lineNum, raw: m[0] }
    }
  }

  const pathRe = new RegExp(TERM_PATH_RE.source, 'g')
  while ((m = pathRe.exec(line)) !== null) {
    const start = m.index
    const end = start + m[0].length
    if (col < start || col >= end) continue
    if (start > 0 && /[A-Za-z0-9_/-]/.test(line[start - 1] ?? '')) continue
    if (/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*$/.test(line.slice(0, start))) continue
    const lineNum = Number(m[1])
    if (!Number.isInteger(lineNum) || lineNum < 1) continue
    const colNum = m[2] !== undefined ? Number(m[2]) : undefined
    const filePath = m[0].slice(0, m[0].indexOf(':'))
    if (!filePath) continue
    const extIdx = filePath.lastIndexOf('.')
    const ext = extIdx >= 0 ? filePath.slice(extIdx + 1) : ''
    if (/^(?:localhost|local|internal|invalid|arpa|com|net|org|edu|gov)$/i.test(ext)) continue
    return colNum !== undefined && Number.isInteger(colNum) && colNum >= 0
      ? { path: filePath, line: lineNum, col: colNum, raw: m[0] }
      : { path: filePath, line: lineNum, raw: m[0] }
  }

  return null
}

export type TerminalEntity =
  | { type: 'link'; url: string }
  | { type: 'path'; ref: TerminalPathRef; lineText: string }

/**
 * Combined hit-test used by the terminal link seam: URLs (including bare
 * `localhost:PORT`, `127.0.0.1:PORT`, and `0.0.0.0:PORT`) take precedence over
 * file path / traceback matches on the same column.
 */
export function findTerminalEntityAt(line: string, col: number): TerminalEntity | null {
  const url = findTerminalUrlAt(line, col)
  if (url) return { type: 'link', url }
  const ref = findTerminalPathAt(line, col)
  if (ref) return { type: 'path', ref, lineText: line.trim() }
  return null
}

// ── Controller ───────────────────────────────────────────────────────────────

export type TermState = 'idle' | 'starting' | 'live' | 'dead'

export interface TermNative {
  start(cols: number, rows: number): Promise<{ ok: boolean; alreadyRunning: boolean; error?: string } | null>
  write(dataB64: string): Promise<boolean>
  drain(): Promise<{ chunks: string[]; alive: boolean } | null>
  replay(): Promise<{ chunk: string; alive: boolean } | null>
  resize(cols: number, rows: number): Promise<boolean>
  kill(): Promise<boolean>
  /** Optional: older adapters simply clear the local bank. */
  clear?(): Promise<boolean>
}

/**
 * The per-session native surface (structurally the session wrappers in
 * mochiRuntime.ts). Kept as a local interface so this module stays free of
 * react-native imports and scripts/test-terminal.ts can run it in node.
 */
export interface TermSessionTransport {
  startSession(
    sessionId: string,
    cwd: string | null,
    cols: number,
    rows: number,
  ): Promise<{ ok: boolean; alreadyRunning: boolean; error?: string } | null>
  writeSession(sessionId: string, dataB64: string): Promise<boolean>
  drainSession(sessionId: string): Promise<{ chunks: string[]; alive: boolean } | null>
  replaySession(sessionId: string): Promise<{ chunk: string; alive: boolean } | null>
  clearSession(sessionId: string): Promise<boolean>
  resizeSession(sessionId: string, cols: number, rows: number): Promise<boolean>
  killSession(sessionId: string): Promise<boolean>
}

/**
 * Bind one session id (and its start cwd) to the generic TermNative shape.
 * Every TerminalController gets its own adapter, so no module-global
 * controller exists and two tabs can never write into one another's PTY.
 */
export function createSessionTermNative(
  transport: TermSessionTransport,
  sessionId: string,
  cwd: string | null | (() => string | null),
): TermNative {
  // The screen can adopt a project folder after the tab/controller was
  // created (projects.tree hydrates late), so read the getter at start time
  // instead of freezing the initial cwd into the adapter.
  const startCwd = () => (typeof cwd === 'function' ? cwd() : cwd)
  return {
    start: (cols, rows) => transport.startSession(sessionId, startCwd(), cols, rows),
    write: (dataB64) => transport.writeSession(sessionId, dataB64),
    drain: () => transport.drainSession(sessionId),
    replay: () => transport.replaySession(sessionId),
    clear: () => transport.clearSession(sessionId),
    resize: (cols, rows) => transport.resizeSession(sessionId, cols, rows),
    kill: () => transport.killSession(sessionId),
  }
}

let termSessionSeq = 0

/**
 * RN-side session id: `term-<timestamp>-<seq>`. Timestamp keeps ids distinct
 * across app restarts; the process-local sequence keeps same-millisecond
 * tabs apart. Python validates the shape again (length ≤ 64, path-safe).
 */
export function newTermSessionId(nowMs: number = Date.now()): string {
  termSessionSeq = (termSessionSeq + 1) % 1_000_000
  return `term-${Math.floor(nowMs)}-${termSessionSeq}`
}

export type TermListener = (snap: { state: TermState; alive: boolean }) => void

export interface TerminalOptions {
  /** Poll cadence while live (BUG-098: the screen passes 50ms). */
  drainMs?: number
  /**
   * RAW output channel (BUG-097): called per drain chunk and once with the
   * replay chunk on start — base64 PTY bytes, never decoded or stripped.
   * The screen forwards each to xterm (atob → Uint8Array → write).
   */
  onChunk?: (b64: string) => void
}

/**
 * Owns one terminal session: start → poll drain → notify.
 * Construct with fakes in tests; the screen passes the real bridge fns.
 *
 * BUG-097: the screen renders through xterm.js, which needs RAW PTY bytes
 * (erases, cursor moves, colors are the point). `rawBank` keeps the last
 * TERM_RAW_BANK_B64_CAP of base64 for replaying into a freshly (re)loaded
 * xterm.
 */
export class TerminalController {
  state: TermState = 'idle'
  alive = false
  error: string | null = null
  /** Raw base64 bank of recent PTY bytes — refills a freshly (re)loaded xterm (BUG-097). */
  rawBank = ''
  /** True while the drain interval is armed. Inactive tabs stay paused. */
  polling = false
  private native: TermNative
  private timer: ReturnType<typeof setInterval> | null = null
  private listeners = new Set<TermListener>()
  private draining = false
  private drainMs: number
  private onChunk: ((b64: string) => void) | null
  /** Set by destroy(); a late start() must kill the shell it just spawned. */
  private destroyed = false

  constructor(native: TermNative, opts: TerminalOptions = {}) {
    this.native = native
    this.drainMs = opts.drainMs ?? TERM_DRAIN_MS
    this.onChunk = opts.onChunk ?? null
  }

  onChange(fn: TermListener): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private emit() {
    const snap = { state: this.state, alive: this.alive }
    this.listeners.forEach((fn) => {
      try {
        fn(snap)
      } catch {
        /* listener failure is inert */
      }
    })
  }

  async start(cols = 80, rows = 24): Promise<boolean> {
    if (this.destroyed) return false
    if (this.state === 'starting' || this.state === 'live') return this.state === 'live'
    this.state = 'starting'
    this.error = null
    this.rawBank = ''
    this.emit()
    let res: { ok: boolean; alreadyRunning: boolean; error?: string } | null = null
    try {
      res = await this.native.start(cols, rows)
    } catch {
      res = null
    }
    if (!res || !res.ok) {
      this.state = 'dead'
      this.error = res?.error ?? 'terminal failed to start'
      this.emit()
      return false
    }
    if (this.destroyed) {
      // The tab was closed while the bridge was spawning — do not leak the
      // fresh PTY (or arm a poll timer for a controller nobody owns).
      try {
        await this.native.kill()
      } catch {
        /* best effort */
      }
      this.state = 'dead'
      return false
    }
    // Reattach paint: bank the RAW replay so a fresh xterm can be refilled,
    // and hand the same bytes to the live renderer.
    try {
      const rep = await this.native.replay()
      if (rep?.chunk) {
        this.rawBank = rep.chunk.length > TERM_RAW_BANK_B64_CAP ? rep.chunk.slice(rep.chunk.length - TERM_RAW_BANK_B64_CAP) : rep.chunk
        this.onChunk?.(this.rawBank)
      }
      this.alive = rep?.alive ?? true
    } catch {
      this.alive = true
    }
    if (this.destroyed) return false
    if (!this.alive) {
      // The shell was already dead before the first drain (crashed between
      // start and replay) — report dead instead of a zombie live session.
      this.state = 'dead'
      this.emit()
      return false
    }
    this.state = 'live'
    this.emit()
    this.beginPoll()
    return true
  }

  private beginPoll() {
    if (this.destroyed) return
    this.stopPoll()
    this.polling = true
    this.timer = setInterval(() => {
      void this.tick()
    }, this.drainMs)
  }

  private stopPoll() {
    // `?? undefined`: node's clearInterval overloads accept Timeout|undefined
    // or number|null|undefined — never Timeout|null — which broke the
    // scripts typecheck (TS2769) under tsconfig.scripts.json.
    clearInterval(this.timer ?? undefined)
    this.timer = null
    this.polling = false
  }

  /**
   * Multi-tab lifecycle: an inactive tab keeps its PTY + controller alive
   * but stops polling. `resume` re-arms only a live session; a dead shell is
   * restarted explicitly through start()/the dead overlay.
   */
  pause(): void {
    this.stopPoll()
  }

  resume(): void {
    if (!this.destroyed && this.state === 'live') this.beginPoll()
  }

  /**
   * Reattach snapshot for a remounted xterm (tab switch / WebView reload):
   * the native replay is the last ~64 KiB of THIS session, and python
   * consumes its pending drain queue with the snapshot, so the next tick
   * continues with only newer bytes. Returns the new raw bank.
   */
  async reattach(): Promise<string> {
    if (this.destroyed) return this.rawBank
    // Never race an in-flight drain: a chunk drained after the replay
    // snapshot would be neither in the snapshot nor paintable later.
    this.stopPoll()
    for (let i = 0; i < 50 && this.draining; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    try {
      const rep = await this.native.replay()
      if (rep) {
        const chunk = rep.chunk ?? ''
        this.rawBank =
          chunk.length > TERM_RAW_BANK_B64_CAP
            ? chunk.slice(chunk.length - TERM_RAW_BANK_B64_CAP)
            : chunk
        const wasAlive = this.alive
        this.alive = rep.alive
        if (rep.alive) {
          // Restored screen (same session id still alive in python): adopt
          // the live shell instead of starting a second one on top of it.
          if (this.state === 'idle' || this.state === 'starting') {
            this.state = 'live'
            this.emit()
          }
        } else if (this.state === 'live') {
          this.state = 'dead'
          this.stopPoll()
          this.emit()
        } else if (this.alive !== wasAlive) {
          this.emit()
        }
      }
    } catch {
      /* reattach is best-effort — the existing bank remains usable */
    }
    return this.rawBank
  }

  /** One drain pass — public so tests drive it without timers. */
  async tick(): Promise<void> {
    if (this.destroyed || this.state !== 'live' || this.draining) return
    this.draining = true
    try {
      const d = await this.native.drain()
      if (!d) return
      const chunks = d.chunks.slice(0, TERM_TICK_CHUNK_CAP)
      for (const c of chunks) {
        if (!c) continue
        // Raw bytes flow to the renderer untouched (erases and cursor moves
        // are the point — BUG-097). Each chunk is independently padded
        // base64 of whole bytes, so the bank concatenation stays valid.
        this.rawBank += c
        if (this.rawBank.length > TERM_RAW_BANK_B64_CAP) {
          // Trim on a 4-char boundary so the bank stays valid base64.
          let cut = this.rawBank.length - TERM_RAW_BANK_B64_CAP
          cut += (4 - (cut % 4)) % 4
          this.rawBank = this.rawBank.slice(cut)
        }
        this.onChunk?.(c)
      }
      const wasAlive = this.alive
      this.alive = d.alive
      if (!d.alive && wasAlive) {
        this.state = 'dead'
        this.stopPoll()
      }
      if (this.alive !== wasAlive) this.emit()
    } finally {
      this.draining = false
    }
  }

  async send(raw: string): Promise<boolean> {
    if (this.destroyed || this.state !== 'live') return false
    try {
      return await this.native.write(b64encodeText(raw))
    } catch {
      return false
    }
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (this.destroyed) return
    try {
      await this.native.resize(cols, rows)
    } catch {
      /* best effort */
    }
  }

  /**
   * Clear this session's scrollback on both sides. The native half matters
   * after a tab switch: reattach repaints from python's replay bank, so
   * wiping only `rawBank` would resurrect cleared output.
   */
  async clear(): Promise<void> {
    const wasPolling = this.polling
    this.stopPoll()
    // An in-flight drain must land before the native bank is wiped, or its
    // pre-clear chunk would paint into the freshly reset xterm.
    for (let i = 0; i < 50 && this.draining; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    this.rawBank = ''
    try {
      await this.native.clear?.()
    } catch {
      /* best effort — the local bank is already empty */
    }
    if (wasPolling) this.resume()
  }

  async kill(): Promise<void> {
    this.stopPoll()
    try {
      await this.native.kill()
    } catch {
      /* best effort */
    }
    this.state = 'dead'
    this.alive = false
    this.emit()
  }

  destroy() {
    this.destroyed = true
    this.stopPoll()
    this.listeners.clear()
  }
}
