import { atom, computed } from 'nanostores'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { AppState } from 'react-native'
import { rpc, onEvent, onServerRequest, getClient, isConnected, connConfig } from './gateway'
import { getEmbeddedGateway } from './mochiRuntime'
import { log } from './log'
import { notifyLocal, setBadge } from './push'
import { bindLiveId, liveIdFor, sessionRows, sessionListComplete, toMs, upsertOptimisticRow, patchRowTitle, bumpSessionActivity } from './sessionList'
import { hookModelState, noteSessionInfo } from './modelState'
import { markAttention, clearAttention, pushToast, chatTabFocused, pendingOpenStoredId, type AttentionKind } from './attention'
import { clearDraft, draftFor, setDraft } from './drafts'
import { activeBotAtom, setActiveBot } from './fleet'
import { activeProjectIdAtom, ensureActiveProjectCwd, newChatProjectId, projectsAtom, refreshProjects } from './workspace'
import { sendQueue, peekQueued, removeQueued, clearSendQueue, queueFor, enqueueSend, type QueuedSend } from './sendQueue'
import { extractMedia, isDataUrlPath, joinedTextOf, appendRefText, stripMediaFromText, mediaSegment } from './media'
import { processAttachments, detachImages, type PendingAttachment } from './mediaSend'
import { isGatewayTimeout, isUnconfirmedSubmit, outboxPinFor, outboxTargetFor, shouldAutoRetry, UnconfirmedSubmitError } from './rpcRetry'
import { migrateV1TranscriptWith } from './transcriptMigrate'
import { isTerminalComplete } from './turnComplete'
import {
  HISTORY_TEXT_MAX,
  reconcileHistoryMessages,
  type ServerInflightTurn,
} from './historyMerge'
// Type-only: erased at runtime, so chat.ts stays free of slash.ts's atom graph
// (chat.ts already cannot load in plain node — react-native/AsyncStorage at
// import time — and this keeps it that way).
import type { CommandMeta } from './slash'
// OpenCode mode transport (OPENCODE-MODE contract — .build/OPENCODE-MODE.md):
// when the thinker is `opencode`, sendPrompt's submit leg routes through
// runOpencodeTurn (prompt + SSE pump) instead of hermes prompt.submit, and the
// drawer's OpenCode sessions hydrate through loadOcHistory. The hermes paths
// below are untouched.
import { thinkerAtom, type Thinker } from './thinker'
import {
  runOpencodeTurn,
  ocSessionFor,
  ocRememberSession,
  ocForgetSession,
  findStoredIdForOcSession,
  ocPickFor,
  rememberOcPick,
  ocSessionDirectory,
  noteOcSessionDir,
  loadOcHistory,
  noteOcInteractiveChanged,
  ocInteractiveRevisionValue,
  type OcTurnHooks,
  type OcPermissionInfo,
  type OcHistoryRow,
} from './opencodeChat'
import {
  ocInterrupt,
  ocMoveSession,
  ocPermissionReply,
  ocListForms,
  ocFormReply,
  ocFormCancel,
  OcError,
  describeOcError,
} from './opencodeClient'
import { parseOcForm, type OcFormInfo, type OcFormAnswer } from './ocForm'
import { ocCommandTurnPayload } from './ocCommands'
import { invalidateOcSessionsCache } from './ocSessionsCache'

// ── Types ──────────────────────────────────────────────────────────────────

/** One block of a message's content, in order (both roles). */
export interface ChatSegment {
  kind: 'thinking' | 'text' | 'media'
  /** Media segments always carry '' — every `.text` reader stays safe. */
  text: string
  /** thinking only — ms timestamp of the segment's first delta. */
  startedAt?: number
  /** thinking only — raw chars received (text is capped; this isn't). */
  chars?: number
  /** thinking only — frozen "8s" elapsed once the segment ends. */
  meta?: string
  // ── media only ──
  mediaType?: 'image' | 'video' | 'audio' | 'file'
  /** Gateway-absolute path (/api/files/* URLs are built from it); '' on an
   *  optimistic user row until upload completes (then localUri renders). */
  path?: string
  name?: string
  size?: number
  mime?: string
  /** Receive side: the gateway can no longer serve the path → error tile. */
  state?: 'ok' | 'missing'
  /** Send side only: the local file while the gateway path doesn't exist
   *  yet. Never set on receive-side segments. */
  localUri?: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  /** Full answer text (all text segments joined) — what copy/speak/search use. */
  text: string
  /** Assistant content in order: thinking blocks interleave with the text
   *  they precede. `text` is the joined text segments, kept in sync. */
  segments?: ChatSegment[]
  streaming?: boolean
  ts: number
  /** 'unconfirmed' (BUG-036): a submit-phase timeout — the frame left the
   *  device but no ack ever came back, so the turn may be running remotely
   *  right now. Renders like a failed row (with retry) but says so
   *  honestly, and is never retried automatically. */
  status?: 'ok' | 'failed' | 'unconfirmed'
  error?: string
  /** Command output card label — set once at row creation by
   *  pushLocalMessage, never mutated afterwards (terminal write-once rows).
   *  Absent on user bubbles, stream rows, and server-resumed history, which
   *  all keep rendering exactly as before. */
  cmd?: CommandMeta
}

export interface ToolItem {
  id: string
  name: string
  preview?: string
  status: 'running' | 'done' | 'failed'
  durationS?: number
}

export interface TodoItem {
  text: string
  done?: boolean
}

/** A live server->client question (approval / clarify / sudo / secret). */
export interface PendingRequest {
  /** The `srq-…` id. Answering is a JSON-RPC response frame carrying this id. */
  id: string
  method: 'approval' | 'clarify' | 'sudo' | 'secret'
  sessionId: string
  /** approval */
  command?: string
  description?: string
  choices?: string[]
  allowPermanent?: boolean
  allowSession?: boolean
  smartDenied?: boolean
  toolName?: string
  /** clarify */
  question?: string
  options?: string[]
  questions?: Array<{ qid: string; question?: string; choices?: string[]; multi_select?: boolean }>
  /** sudo / secret */
  prompt?: string
  envVar?: string
  replayed?: boolean
}

/** Everything the chat screen renders for one session. */
export interface SessionState {
  /** Live gateway session id (changes on every resume; used for RPCs + events). */
  id: string
  /** Durable id in the gateway's store (used to resume in a later app launch). */
  storedId: string
  /** Wall-clock ms this session was created locally, for ordering chats
   *  before the server's `started_at` is known. (Event-seq watermarks for
   *  reconnect replay live in JsonRpcGatewayClient — storing a per-event seq
   *  here re-rendered the UI at event rate, and the gateway's per-session
   *  counter is meaningless across conversations anyway.) */
  createdAtMs: number
  title: string
  messages: ChatMessage[]
  tools: ToolItem[]
  todos: TodoItem[]
  usage: string
  busy: boolean
  /**
   * The backend released this live session (idle timeout / LRU evict). The
   * transcript is still on screen but the handle is dead; the next send
   * transparently resumes it from its stored id.
   */
  detached?: boolean
  /**
   * The optimistic new-chat window: the entry lives under a temp key with a
   * pseudo stored id (`new:…`) while session.create is in flight. In-memory
   * only — never persisted, and cleared by the re-key when the real session
   * lands. A provisional entry must never be handed to an RPC; resolve it
   * through `activeLiveId()` / `ensureSession()` instead.
   */
  provisional?: boolean
}

const EMPTY: SessionState = {
  id: '',
  storedId: '',
  createdAtMs: 0,
  title: '',
  messages: [],
  tools: [],
  todos: [],
  usage: '',
  busy: false,
}

// ── Storage keys ───────────────────────────────────────────────────────────

/** The last session we were in, so relaunch lands back in the same conversation. */
const LAST_SESSION_KEY = 'hermes.activeSession.v1'
/** live session id -> stored session id, so a relaunch can resume it. */
const STORED_ID_MAP_KEY = 'hermes.storedIdMap.v1'
export const OUTBOX_KEY = 'hermes.outbox.v1'
const transcriptKey = (sessionId: string) => `hermes.transcript.${sessionId}.v1`
/** Transcripts are keyed by the DURABLE stored id — the live id is re-minted
 *  on every resume, so a key taken from it strands the blob: writes land
 *  under this run's live id, and after a restart nothing reads that key
 *  again. The `.v2` suffix (not just a new key derivation) guarantees a
 *  stored-keyed entry can never collide with a legacy live-keyed `.v1`
 *  entry; `migrateV1Transcript` moves the old ones across lazily. */
const transcriptV2Key = (storedId: string) => `hermes.transcript.${storedId}.v2`

export { LAST_SESSION_KEY as SESSION_KEY, STORED_ID_MAP_KEY }

const MAX_MESSAGES = 300
const MAX_TOOLS = 50
const MAX_OUTBOX = 20

// ── Store ──────────────────────────────────────────────────────────────────

/** Every session this app has touched, keyed by LIVE session id. */
export const sessionsById = atom<Record<string, SessionState>>({})
/** Which session the chat screen is showing. */
export const activeSession = atom<string | null>(null)
/** The active session's live id — the thing you pass to every scoped RPC. */
export const activeSessionId = computed(activeSession, id => (id && sessionsById.get()[id] ? id : null))
/** Server requests awaiting an answer, grouped by the session they block. */
const pendingBySession = atom<Record<string, PendingRequest[]>>({})
/** Queued prompts that could not be sent yet (offline). */
/** One outbox entry: text composed offline, pinned to the chat it was
 *  composed for (BUG-008). `storedId: ''` = legacy unpinned entry from an
 *  older install — flushed with the old active-chat contract.
 *  `originId` (BH-000019) = the live/temp id of the chat the text was
 *  COMPOSED in — for an optimistic new-chat window the pseudo stored id is
 *  unpinnable (BH-000018), so this is the only record of which chat the
 *  text belongs to; a flush routes through it while the window still
 *  exists (see outboxTargetFor). */
export interface OutboxItem {
  storedId: string
  text: string
  originId?: string
}
export const outbox = atom<OutboxItem[]>([])

const view = computed([sessionsById, activeSession], (map, id): SessionState =>
  (id && map[id]) || EMPTY,
)

export const messages = computed(view, (s) => s.messages)
export const tools = computed(view, (s) => s.tools)
export const todos = computed(view, (s) => s.todos)
export const usage = computed(view, (s) => s.usage)
export const agentBusy = computed(view, (s) => s.busy)
export const activeTitle = computed(view, (s) => s.title)

/**
 * `session.list` returns DURABLE (stored) ids while every RPC and event is
 * keyed by the LIVE id. The session list has to bridge the two, so expose the
 * active session's stored id.
 */
export const activeStoredId = computed(view, (s) => s.storedId)

/**
 * Stored ids whose visible chat is still being fetched — a placeholder with
 * no cached transcript yet, waiting on the session.resume round-trip. The
 * chat screen renders a loading state for these instead of the new-chat
 * starters, so a slow first open never reads as "a brand-new empty chat".
 */
export const sessionLoadings = atom<Record<string, true>>({})

function setSessionLoading(storedId: string | undefined, on: boolean) {
  if (!storedId || isPseudoStoredId(storedId)) return
  const cur = sessionLoadings.get()
  if (on) {
    if (!cur[storedId]) sessionLoadings.set({ ...cur, [storedId]: true })
  } else if (cur[storedId]) {
    const next = { ...cur }
    delete next[storedId]
    sessionLoadings.set(next)
  }
}

/** The question blocking the session the user is looking at, if any. */
export const pendingRequest = computed([pendingBySession, activeSession], (map, id): PendingRequest | null => {
  if (!id) return null
  const list = map[id]
  return list && list.length ? list[0] : null
})

/** How many questions are waiting across ALL sessions — drives the tab badge. */
export const pendingCount = computed(pendingBySession, map =>
  Object.values(map).reduce((n, l) => n + (l?.length ?? 0), 0),
)

/** True when any session has work in flight. */
export const anyBusy = computed(sessionsById, map => Object.values(map).some((s) => s.busy))

/** Stored ids of sessions with a turn running — for the session list. */
export const busyStoredIds = computed(sessionsById, map =>
  Object.values(map)
    .filter((s) => s.busy)
    .map((s) => s.storedId)
    .filter(Boolean),
)

/** Stored ids of sessions with an unanswered question — for the session list. */
export const pendingStoredIds = computed([sessionsById, pendingBySession], (map, pend): string[] => {
  const out: string[] = []
  for (const [liveId, list] of Object.entries(pend)) {
    if (list?.length) {
      const stored = map[liveId]?.storedId
      if (stored) out.push(stored)
    }
  }
  return out
})

/**
 * Read-only re-key of `pendingBySession` into STORED ids — the Inbox's source
 * (lib/inbox). Mirrors `pendingStoredIds`'s live→stored mapping, but keeps the
 * requests themselves so the row can say WHAT is being asked. Requests filed
 * under a live id no `sessionsById` entry tracks (BUG-086: sessions started on
 * the host by an automation/CLI) have no stored id to file them under, so they
 * stay out — the chat screen's aggregate card owns those.
 *
 * Read-only by construction: the map's arrays are shared, never copied, and
 * nothing here mutates them.
 */
export const pendingByStoredId = computed([sessionsById, pendingBySession], (map, pend): Record<string, PendingRequest[]> => {
  const out: Record<string, PendingRequest[]> = {}
  for (const [liveId, list] of Object.entries(pend)) {
    if (!list?.length) continue
    const stored = map[liveId]?.storedId
    if (stored) out[stored] = list
  }
  return out
})

/** BUG-086: pendingBySession keys that no sessionsById entry tracks — the
 *  raw live id of a session started elsewhere (automation/CLI on the host).
 *  These questions are perfectly answerable (the answer is a JSON-RPC
 *  response frame keyed by the `srq-…` id — no session tracking needed);
 *  they just have no row, so the chat screen renders ONE aggregate card. */
export const pendingUntrackedIds = computed([sessionsById, pendingBySession], (map, pend): string[] =>
  Object.keys(pend).filter((liveId) => pend[liveId]?.length && !map[liveId]),
)

/** The untracked questions themselves (BUG-086), in arrival order — the
 *  aggregate card's payload. */
export const pendingUntracked = computed([sessionsById, pendingBySession], (map, pend): PendingRequest[] => {
  const out: PendingRequest[] = []
  for (const [liveId, list] of Object.entries(pend)) {
    if (!map[liveId] && list?.length) out.push(...list)
  }
  return out
})

// ── Shell-facing summary keys ───────────────────────────────────────────────
//
// flushStreams re-roots sessionsById on every 33ms token batch (patchSession),
// and every array/map computed over it mints a fresh identity per evaluation —
// nanostores notifies on !Object.is, so subscribers like the always-mounted
// ScreenShell (and the mounted-forever Sidebar it feeds) re-rendered at the
// full flush rate all through a streaming turn. These string computeds carry
// only shell-relevant fields: an identical string across message-only flushes
// bails on Object.is, so the shell re-renders at real turn edges, title
// changes, and chat-list changes — never per token batch. Message arrays are
// still read fresh via sessionsById.get()/listen (ref-read) where needed.

/** Everything the drawer/shell derive from the session map, folded into one
 *  comparable string: the key set (sessions added/removed via their live ids)
 *  plus each entry's title/busy/storedId/createdAtMs. */
export const sessionsSummaryKey = computed(sessionsById, (map) =>
  Object.entries(map)
    .map(([id, s]) => `${id}|${s.title ?? ''}|${s.busy ? 1 : 0}|${s.storedId ?? ''}|${s.createdAtMs ?? 0}`)
    .sort()
    .join(';'),
)

/** busyStoredIds as a stable string — same content, identity that survives
 *  flushes that don't flip a busy flag. */
export const busyStoredKey = computed(sessionsById, (map) =>
  Object.values(map)
    .filter((s) => s.busy)
    .map((s) => s.storedId)
    .filter(Boolean)
    .sort()
    .join(','),
)

/** Messages queued for the chat on screen (composed while a turn ran). */
export const activeQueue = computed([sendQueue, activeStoredId], (map, stored): QueuedSend[] =>
  (stored && map[stored]) || [],
)

// ── Mascot moments ─────────────────────────────────────────────────────────
// One-shot edges the mascot waterfall consumes (useMochiState). Every atom is
// sid-stamped: the hook accepts a moment only when `sid` matches the session
// the user is looking at AT LAND TIME (a background chat's completion must
// not animate the foreground mascot).

/** Turn-shape moments: 'success' is promoted to a displayed 'celebration' by
 *  the hook when its own busy-start timestamp says the turn ran ≥30s. */
export const mochiMoment = atom<{
  kind: 'success' | 'error' | 'celebration' | 'apologetic' | 'greeting'
  sid: string
  at: number
} | null>(null)

/** A user prompt left the composer — sendPrompt is the single funnel (direct
 *  sends AND queued heads via maybeFlushQueue). Thank-you/shy regexes and the
 *  task-received perk both read this. */
export const mochiSent = atom<{ text: string; sid: string; at: number } | null>(null)

/** The chat on screen has had its live handle released (session.reclaimed) —
 *  the mascot's low-battery state. Keyed by the ACTIVE live id: sessionsById
 *  is keyed by live ids, and a stored id can never index it. */
export const activeDetached = computed([sessionsById, activeSession], (m, id) =>
  !!(id && m[id]?.detached),
)

/** Failure strip for the chat screen. The optimistic switch/create already
 *  put the user ON the target chat when the RPC fails, so the failure must
 *  surface there (tap to retry) — not in an Alert on the screen they just
 *  left. Cleared at the top of every switch/new-chat attempt and on success. */
export const chatBanner = atom<{ text: string; retry?: () => void } | null>(null)

let uid = 0
const nid = () => `m${Date.now()}_${uid++}`

/** BUG-036 (client half): one uuid v4 per LOGICAL composer submit, attached
 *  to prompt.submit so the server can dedupe replays of an ambiguous frame.
 *  crypto.randomUUID when Web Crypto exists; an RFC-4122-shaped v4 fallback
 *  otherwise (Hermes ships no crypto global, and chat.ts must stay loadable
 *  in plain node for the tsx suites). */
function mintRequestId(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  const b = new Uint8Array(16)
  for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0'))
  return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10, 16).join('')}`
}

// ── Helpers ────────────────────────────────────────────────────────────────

function textOf(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) {
    return v
      .map((b) => {
        if (typeof b === 'string') return b
        if (b && typeof b === 'object') {
          const o = b as Record<string, unknown>
          if (typeof o.text === 'string') return o.text
          if (typeof o.content === 'string') return o.content
        }
        return ''
      })
      .join('')
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    if (typeof o.text === 'string') return o.text
  }
  return ''
}

/** Mutate the active session's state. No-ops when nothing is active. */
function patchActive(patch: Partial<SessionState>) {
  const id = activeSession.get()
  if (!id) return
  const map = sessionsById.get()
  const cur = map[id]
  if (!cur) return
  sessionsById.set({ ...map, [id]: { ...cur, ...patch } })
}

// Exported for the drawer's rename flow (BUG-006): a successful manual
// rename patches the open chat's in-memory title so the header updates
// without waiting for an event echo or the next list poll.
export function patchSession(id: string, patch: Partial<SessionState>) {
  const map = sessionsById.get()
  const cur = map[id]
  if (!cur) return
  sessionsById.set({ ...map, [id]: { ...cur, ...patch } })
}

function makeSession(id: string, storedId: string, title = '', createdAtMs = Date.now()): SessionState {
  return { ...EMPTY, id, storedId, title: title || 'New chat', createdAtMs }
}

/** The map key of whichever entry currently represents a stored id: the
 *  bound live id's entry if it exists, else the optimistic `pending:`
 *  placeholder. Cache hydration patches THIS key — patching the stored id
 *  itself would silently no-op (no entry is ever keyed by it). */
function entryKeyFor(storedId: string): string {
  const map = sessionsById.get()
  const live = liveIdFor(storedId)
  if (live && map[live]) return live
  if (map[`pending:${storedId}`]) return `pending:${storedId}`
  return live ?? `pending:${storedId}`
}

// ── Stream batching ────────────────────────────────────────────────────────
//
// `thinking.delta` / `reasoning.delta` / `message.delta` arrive coalesced by
// the gateway at ~30 Hz (its WS transport batches per 33 ms — see
// tui_gateway/ws.py `_TOKEN_COALESCE_S`). Streaming rows render as a single
// plain-Text node, so one store patch per server flush batch is cheap and the
// stream reads like the CLI's per-token output. The buffer exists to absorb
// burst-delivered frames into one render; terminal events flush synchronously.

const FLUSH_MS = 33

interface StreamBuf {
  thinking: string
  text: string
  dirty: boolean
}
const streamBufs = new Map<string, StreamBuf>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

function queueStream(sessionId: string, kind: 'thinking' | 'text', delta: string) {
  let buf = streamBufs.get(sessionId)
  if (!buf) {
    buf = { thinking: '', text: '', dirty: false }
    streamBufs.set(sessionId, buf)
  }
  if (kind === 'thinking') buf.thinking += delta
  else buf.text += delta
  buf.dirty = true
  if (!flushTimer) {
    flushTimer = setTimeout(flushStreams, FLUSH_MS)
  }
}

/** Apply buffered deltas now. Called by the timer and before every terminal patch. */
function flushStreams() {
  flushTimer = null
  for (const [sid, buf] of streamBufs) {
    if (!buf.dirty) continue
    buf.dirty = false
    const thinking = buf.thinking
    const text = buf.text
    buf.thinking = ''
    buf.text = ''
    const s = sessionsById.get()[sid]
    if (!s) continue
    if (!thinking && !text) continue

    // Both streams land on the tail assistant bubble as ORDERED segments:
    // think → answer, and a model that re-thinks after emitting text opens a
    // NEW thinking block below that output instead of appending to the first.
    let messages = [...s.messages]
    let i = messages.length - 1
    while (i >= 0 && !(messages[i].role === 'assistant' && messages[i].streaming)) i--
    if (i < 0) {
      messages.push({ id: nid(), role: 'assistant', text: '', streaming: true, ts: Date.now() })
      i = messages.length - 1
    }
    const m = messages[i]
    const segments: ChatSegment[] = m.segments ? [...m.segments] : (m.text ? [{ kind: 'text', text: m.text }] : [])

    if (thinking) {
      const last = segments[segments.length - 1]
      if (last?.kind === 'thinking') {
        segments[segments.length - 1] = {
          ...last,
          text: (last.text + thinking).slice(-8000),
          chars: (last.chars ?? 0) + thinking.length,
        }
      } else {
        segments.push({ kind: 'thinking', text: thinking.slice(-8000), startedAt: Date.now(), chars: thinking.length })
      }
    }
    if (text) {
      const last = segments[segments.length - 1]
      if (last?.kind === 'text') {
        segments[segments.length - 1] = { ...last, text: (last.text + text).slice(0, HISTORY_TEXT_MAX) }
      } else {
        // Thinking resolved into output — freeze that block's meta at its end.
        if (last?.kind === 'thinking' && !last.meta) {
          segments[segments.length - 1] = { ...last, meta: formatThinkMeta(last.startedAt ?? 0, last.chars ?? 0) }
        }
        segments.push({ kind: 'text', text: text.slice(0, HISTORY_TEXT_MAX) })
      }
    }

    const fullText = segments
      .filter((seg) => seg.kind === 'text')
      .map((seg) => seg.text)
      .join('')
    messages[i] = { ...m, text: fullText.slice(0, HISTORY_TEXT_MAX), segments }
    patchSession(sid, { messages })
  }
}

/** Freeze the elapsed meta on thinking segments that never got text after them. */
function freezeThoughts(m: ChatMessage): ChatMessage {
  if (!m.segments?.some((seg) => seg.kind === 'thinking' && !seg.meta)) return m
  return {
    ...m,
    segments: m.segments.map((seg) =>
      seg.kind === 'thinking' && !seg.meta
        ? { ...seg, meta: formatThinkMeta(seg.startedAt ?? 0, seg.chars ?? seg.text.length) }
        : seg),
  }
}

/** "8s" elapsed timer for the thinking header — just the time, no token
 *  estimates (user call: speed readouts next to thinking read as noise).
 *  `now` is injectable so the live block can tick its elapsed counter on
 *  its own heartbeat. */
export function formatThinkMeta(startedAt: number, chars: number, now: number = Date.now()): string {
  if (!startedAt || !chars) return ''
  const secs = Math.max(1, Math.round((now - startedAt) / 1000))
  return `${secs}s`
}

// ── Transcript persistence (per session) ───────────────────────────────────

/** What a cached transcript holds. Legacy rows are a bare message array; the
 *  v1 envelope wraps messages plus the last turn's tool log (and, on v2
 *  keys, the chat title) so the collapsed "N tool calls" line and the header
 *  survive app restarts and session switches. */
interface PersistedTranscript {
  v: 1
  title?: string
  messages: ChatMessage[]
  tools: ToolItem[]
}

function sanitizeTools(raw: unknown): ToolItem[] {
  if (!Array.isArray(raw)) return []
  const ok = raw.filter(
    (t): t is ToolItem =>
      !!t && typeof t === 'object' && typeof (t as ToolItem).id === 'string' &&
      typeof (t as ToolItem).name === 'string' &&
      ((t as ToolItem).status === 'running' || (t as ToolItem).status === 'done' || (t as ToolItem).status === 'failed'),
  )
  return ok.map((t) => ({ ...t, status: t.status === 'running' ? 'done' as const : t.status })).slice(-MAX_TOOLS)
}

/** `new:…` pseudo stored id — the optimistic new-chat window's stand-in.
 *  There is nothing durable to key a transcript by yet. */
function isPseudoStoredId(storedId: string): boolean {
  return storedId.startsWith('new:')
}

const PERSIST_DEBOUNCE_MS = 500
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * Trailing per-chat debounce (same pattern as drafts.ts / sendQueue.ts):
 * JSON.stringify of up to 300 messages × 32KB must not run on the swap or
 * turn-end tick — it hitched the exact frame the new transcript mounts on.
 * The timer re-resolves the CURRENT entry for the stored id when it fires,
 * so a chat that rotated (or was deleted) between schedule and fire is read
 * fresh, never from a stale snapshot. A hard kill loses ≤500ms of cache —
 * the server stays authoritative and resume rebuilds. Don't extend the
 * debounce casually.
 */
function schedulePersist(liveId: string) {
  const stored = sessionsById.get()[liveId]?.storedId
  if (!stored || isPseudoStoredId(stored)) return
  const t = persistTimers.get(stored)
  if (t) clearTimeout(t)
  persistTimers.set(stored, setTimeout(() => {
    persistTimers.delete(stored)
    const map = sessionsById.get()
    const live = liveIdFor(stored)
    const s = (live && map[live]) || map[`pending:${stored}`] || Object.values(map).find((x) => x.storedId === stored)
    if (s) void persistSession(s)
  }, PERSIST_DEBOUNCE_MS))
}

/** Cached-transcript hygiene: a send-side localUri points at a picker/cache
 *  file that is usually evicted by the next launch (its contract is
 *  send-side-only), and an unpaired inline data-URL segment is megabytes of
 *  base64 — neither belongs in an AsyncStorage blob. Server history is
 *  authoritative and re-supplies both on resume; the stripped data-URL
 *  segment keeps a `missing` marker so the offline cache shows a tile
 *  instead of silently trying to render a dropped path. */
function persistableMessages(list: ChatMessage[]): ChatMessage[] {
  return list.slice(-MAX_MESSAGES).map((m) => {
    if (!m.segments?.some((seg) => seg.kind === 'media' && (seg.localUri || isDataUrlPath(seg.path)))) return m
    return {
      ...m,
      segments: m.segments.map((seg) => {
        if (seg.kind !== 'media') return seg
        if (seg.localUri) return { ...seg, localUri: undefined }
        if (isDataUrlPath(seg.path)) return { ...seg, state: 'missing' as const }
        return seg
      }),
    }
  })
}

async function persistSession(s: SessionState) {
  const stored = s.storedId
  if (!stored || isPseudoStoredId(stored)) return
  try {
    const payload: PersistedTranscript = {
      v: 1,
      title: s.title,
      messages: persistableMessages(s.messages),
      tools: s.tools.slice(-MAX_TOOLS),
    }
    await AsyncStorage.setItem(transcriptV2Key(stored), JSON.stringify(payload))
  } catch {
    /* best effort */
  }
}

/**
 * One-time v1→v2 migration, run lazily when a v2 read misses. The sweep
 * itself lives node-safe in transcriptMigrate.ts (pinned in
 * scripts/test-queue.ts); Pairs that fell out of the 200-entry map cap are
 * unreachable junk — bounded and best-effort by design (no key enumeration
 * API is in use).
 */
async function migrateV1Transcript(storedId: string): Promise<string | null> {
  if (!storedIdMapLoaded) await loadStoredIdMap()
  return migrateV1TranscriptWith(AsyncStorage, storedId, { v1: transcriptKey, v2: transcriptV2Key }, storedIdMap)
}

/** Load a cached transcript for a chat we have no messages for yet. Takes
 *  the STORED id and patches whichever entry currently represents it
 *  (bound live id, or the `pending:` placeholder). Never clobbers: the
 *  guards re-read state after the await, so server history that lands first
 *  wins and the placeholder's cached messages survive only on a lazy
 *  session (server returned none). */
async function loadCachedTranscript(storedId: string) {
  if (sessionsById.get()[entryKeyFor(storedId)]?.messages.length) return
  try {
    let raw = await AsyncStorage.getItem(transcriptV2Key(storedId))
    if (!raw) raw = await migrateV1Transcript(storedId)
    if (!raw) return
    const parsed = JSON.parse(raw) as PersistedTranscript | Array<ChatMessage & { thinking?: string; thinkMeta?: string }>
    // Legacy transcripts are a bare message array; the wrapped form adds tools.
    const legacy = Array.isArray(parsed)
    const list = (legacy ? parsed : parsed.messages) as Array<ChatMessage & { thinking?: string; thinkMeta?: string }>
    if (!Array.isArray(list) || !list.length) return
    // Transcripts from the interim build carried a single `thinking` field —
    // normalize into ordered segments.
    const normalized = list.map((m) => {
      if (m.segments || typeof m.thinking !== 'string' || !m.thinking.trim()) return m
      const segments: ChatSegment[] = [{ kind: 'thinking', text: m.thinking, meta: m.thinkMeta }]
      if (m.text) segments.push({ kind: 'text', text: m.text })
      return { ...m, segments }
    })
    // Fire-time re-resolution: the entry may have been re-keyed (placeholder
    // consumed by the resume's merge) or filled (server history) while the
    // storage read was in flight.
    const target = entryKeyFor(storedId)
    const cur = sessionsById.get()[target]
    if (cur?.messages.length) return
    const patch: Partial<SessionState> = { messages: normalized.slice(-MAX_MESSAGES) }
    if (!legacy) patch.tools = sanitizeTools(parsed.tools)
    // The envelope's title fills placeholder headers only — a title from the
    // row or a session event is always fresher.
    if (!legacy && parsed.title && parsed.title !== 'New chat' && (cur?.title ?? 'New chat') === 'New chat') {
      patch.title = parsed.title
    }
    patchSession(target, patch)
  } catch {
    /* best effort */
  }
}

/** Restore just the persisted tool log — used when the server supplies the
 *  messages, since the tool log only ever existed on this device. */
async function loadCachedTools(storedId: string) {
  if (sessionsById.get()[entryKeyFor(storedId)]?.tools.length) return
  try {
    let raw = await AsyncStorage.getItem(transcriptV2Key(storedId))
    if (!raw) raw = await migrateV1Transcript(storedId)
    if (!raw) return
    const parsed = JSON.parse(raw) as PersistedTranscript | unknown[]
    if (Array.isArray(parsed)) return
    const target = entryKeyFor(storedId)
    if (sessionsById.get()[target]?.tools.length) return
    patchSession(target, { tools: sanitizeTools(parsed.tools) })
  } catch {
    /* best effort */
  }
}

/** Delete every cached transcript belonging to a stored id: the v2 key, the
 *  interim stored-keyed v1, and any legacy live-keyed v1 still mapped. */
async function dropCachedTranscript(storedId: string) {
  try {
    await AsyncStorage.removeItem(transcriptV2Key(storedId))
    await AsyncStorage.removeItem(transcriptKey(storedId))
    for (const [live, st] of Object.entries(storedIdMap)) {
      if (st === storedId) await AsyncStorage.removeItem(transcriptKey(live))
    }
  } catch {
    /* best effort */
  }
}

// ── Stored-id map (live id -> durable id, survives relaunch) ───────────────

let storedIdMap: Record<string, string> = {}
/** Set once loadStoredIdMap has run, so callers (and the v1→v2 migration)
 *  can lazy-load on first need instead of keying off "map looks empty". */
let storedIdMapLoaded = false

async function loadStoredIdMap() {
  try {
    const raw = await AsyncStorage.getItem(STORED_ID_MAP_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, string>
      if (parsed && typeof parsed === 'object') storedIdMap = parsed
    }
  } catch {
    storedIdMap = {}
  }
  storedIdMapLoaded = true
}

async function rememberStoredId(liveId: string, storedId: string) {
  if (!liveId || !storedId || storedIdMap[liveId] === storedId) return
  // BUG-064: delete-then-set refreshes the key's insertion order — a plain
  // assignment kept an old key in its original slot, so the 200-cap evicted
  // long-lived ACTIVE pairs while stale ones survived (and evictions strand
  // their legacy v1 transcript blobs forever).
  delete storedIdMap[liveId]
  storedIdMap[liveId] = storedId
  // Bound the map so it can't grow forever.
  const entries = Object.entries(storedIdMap)
  if (entries.length > 200) storedIdMap = Object.fromEntries(entries.slice(-200))
  try {
    await AsyncStorage.setItem(STORED_ID_MAP_KEY, JSON.stringify(storedIdMap))
  } catch {
    /* best effort */
  }
}

export function storedIdFor(liveId: string): string | undefined {
  return storedIdMap[liveId]
}

// ── Outbox ─────────────────────────────────────────────────────────────────

async function persistOutbox() {
  try {
    await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox.get()))
  } catch {
    /* best effort */
  }
}

function enqueueOffline(text: string, storedId = '', originId?: string) {
  // BH-000018: never pin to a pseudo stored id (`new:…`) — flushOutbox can
  // neither match a live entry for one nor resume it, so a pseudo-pinned
  // item sat undeliverable forever. Fall back to the unpinned contract.
  const pin = outboxPinFor(storedId)
  outbox.set([...outbox.get(), { storedId: pin, text, ...(originId ? { originId } : {}) }].slice(0, MAX_OUTBOX))
  void persistOutbox()
}

export async function loadOutbox() {
  try {
    const raw = await AsyncStorage.getItem(OUTBOX_KEY)
    if (raw) {
      const list = JSON.parse(raw) as unknown
      if (Array.isArray(list)) {
        // Accept both shapes: legacy `string[]` entries (storedId '') and
        // pinned `OutboxItem[]` entries. Pins to pseudo `new:` ids (written
        // before the BH-000018 fix) normalize to unpinned here, so an
        // upgraded install can never carry a forever-undeliverable item.
        // BH-000019's `originId` survives the reload (it is a live/temp id —
        // after a restart nothing tracks it and outboxTargetFor falls back).
        const items: OutboxItem[] = []
        for (const x of list) {
          if (typeof x === 'string') items.push({ storedId: '', text: x })
          else if (x && typeof x === 'object' && typeof (x as { text?: unknown }).text === 'string') {
            const rawStored = (x as { storedId?: unknown }).storedId
            const rawOrigin = (x as { originId?: unknown }).originId
            items.push({
              storedId: outboxPinFor(typeof rawStored === 'string' ? rawStored : undefined),
              text: (x as { text: string }).text,
              ...(typeof rawOrigin === 'string' && rawOrigin ? { originId: rawOrigin } : {}),
            })
          }
        }
        outbox.set(items.slice(0, MAX_OUTBOX))
      }
    }
  } catch {
    /* best effort */
  }
}

/** BUG-019: clear the in-memory outbox WITHOUT touching storage — the
 *  backend-identity switch runs this before re-reading, so a previous
 *  machine's unsent texts never survive into the new pairing (a failed
 *  shelf reload must not leave the old machine's texts live in the atom). */
export function resetOutbox() {
  outbox.set([])
}

export async function flushOutbox(): Promise<void> {
  // BUG-002: send one at a time and remove each item BEFORE its send — the
  // old clear-then-iterate dropped every item after the first failure (its
  // catch re-enqueued only the failing text; the caller swallows the throw).
  // Items after a failure now simply stay queued. Single enqueue layer
  // (BUG-008): a failed send is re-enqueued by sendPrompt's own offline
  // path, never re-added here.
  while (outbox.get().length) {
    const [item, ...rest] = outbox.get()
    outbox.set(rest)
    await persistOutbox()
    // BH-000019: the flush catch below decides "did sendPrompt already
    // re-enqueue this text?" by snapshot — an origin-routed send that fails
    // re-enqueues under the chat's REAL stored id (not this item's pin), so
    // the old same-storedId check missed it and re-added the item too,
    // double-delivering the text.
    const beforeCount = outbox.get().length
    try {
      // BH-000019: route through the chat the text was COMPOSED in whenever
      // that window/session is still tracked — an unpinned item from an
      // optimistic new-chat window used to flush through ensureSession()
      // against the flush-time ACTIVE chat, so text typed in window B landed
      // in chat A while B kept the stale 'failed' row.
      const target = outboxTargetFor(item, new Set(Object.keys(sessionsById.get())))
      let deliveredVia = ''
      if (target.kind === 'origin') {
        const state = sessionsById.get()[target.id]
        if (state?.provisional) {
          // The window is still provisional: resolve through ITS keyed
          // create (starting one if none is in flight), then send pinned to
          // the fresh live id — never the active chat.
          const sid = await createForWindow(target.id)
          await sendPrompt(item.text, { session: sid })
          deliveredVia = sid
        } else {
          // A live (non-provisional) origin entry: the exact chat it was
          // composed in, by live id.
          await sendPrompt(item.text, { session: target.id })
          deliveredVia = target.id
        }
      } else if (target.kind === 'pinned') {
        // Pinned (BUG-008): deliver to the chat it was composed for, never
        // to whichever chat happens to be active at flush time.
        const live = Object.values(sessionsById.get()).find((s) => s.storedId === target.storedId)?.id
        if (live) {
          await sendPrompt(item.text, { session: live })
        } else {
          // Not tracked (cold boot / evicted handle): a quiet resume brings
          // the handle back; a not-found answer means the chat is gone.
          try {
            const freshSessionId = await resumeOrRecoverOc(target.storedId)
            await sendPrompt(item.text, { session: freshSessionId })
            deliveredVia = freshSessionId
          } catch (resumeErr) {
            if (!isSessionNotFound(resumeErr)) throw resumeErr
            log('warn', 'chat', `outbox item dropped — chat ${target.storedId} no longer exists`)
          }
        }
      } else {
        await sendPrompt(item.text)
      }
      // The stale 'failed' row from the original offline failure would
      // duplicate the freshly delivered message — drop it (BUG-008).
      // BH-000019: an origin-routed delivery re-keys the composing window
      // onto the real session (carrying its failed row along), so clean up
      // by the LIVE id we delivered through, not just the stored-id match
      // (an unpinned item's storedId is '' and matches nothing).
      dropMatchingFailedRow(item.storedId, item.text, deliveredVia || undefined)
    } catch (err) {
      // sendPrompt's offline path re-enqueued the failed item; if it threw
      // for a reason that did NOT re-enqueue (e.g. the pinned guard), put
      // it back so nothing is lost. Either way, stop — remaining items
      // stay queued for the next flush.
      // BUG-036: EXCEPT an unconfirmed submit — the text may be running on
      // the machine right now, the visible row keeps the manual retry, and
      // a re-enqueued copy would silently fire again on the next flush.
      if (
        shouldAutoRetry('submit', err) &&
        !(outbox.get().length > beforeCount && outbox.get().some((x) => x.text === item.text))
      ) {
        outbox.set([...outbox.get(), item].slice(0, MAX_OUTBOX))
        void persistOutbox()
      }
      throw err
    }
  }
}

/** Remove the first failed user row matching a just-flushed outbox item so
 *  the transcript doesn't show the text twice (failed row + sent row).
 *  `liveId` (BH-000019) matches the entry an origin-routed delivery just
 *  delivered through — the composing window's failed row re-keyed onto it —
 *  which a storedId of '' (unpinned pseudo-composed item) can never name. */
function dropMatchingFailedRow(storedId: string, text: string, liveId?: string) {
  const map = sessionsById.get()
  const entry = (liveId ? map[liveId] : undefined) ?? Object.values(map).find((s) => s.storedId === storedId)
  if (!entry) return
  const idx = entry.messages.findIndex((m) => m.role === 'user' && m.status === 'failed' && m.text === text)
  if (idx < 0) return
  patchSession(entry.id, { messages: entry.messages.filter((_, i) => i !== idx) })
}

// ── Queued attachments (memory-only) ───────────────────────────────────────
//
// Messages composed while a turn runs ride the busy-queue; attachments
// composed with them ride THIS map, keyed by the queued send's id. It is
// deliberately not persisted — a PendingAttachment points at a local file
// uri and a gateway upload that have no meaning after a restart (sendQueue
// storage stays {id,text,ts}, and loadSendQueue drops the empty-text items
// attachment-only sends produce). The queue strip's remove/edit/steer
// actions (chat.tsx) and a successful flush are the cleanup points.

const queuedAttachments = new Map<string, PendingAttachment[]>()

/** Hand a queued message's attachments over to chat.ts (composer → queue). */
export function setQueuedAttachments(queuedId: string, attachments: PendingAttachment[]): void {
  if (attachments.length) queuedAttachments.set(queuedId, attachments)
  else queuedAttachments.delete(queuedId)
}

/** Take (and forget) a queued message's attachments — the queue strip's
 *  Edit flow moves them back into the composer so nothing is silently lost. */
export function takeQueuedAttachments(queuedId: string): PendingAttachment[] {
  const list = queuedAttachments.get(queuedId)
  queuedAttachments.delete(queuedId)
  return list ?? []
}

/** Build a user row's ordered segments: the words, then each attachment as a
 *  media segment (localUri while there is no gateway path yet). */
function userSegmentsFor(text: string, attachments: readonly PendingAttachment[]): ChatSegment[] {
  const segments: ChatSegment[] = []
  if (text) segments.push({ kind: 'text', text })
  for (const att of attachments) {
    segments.push(
      mediaSegment({
        mediaType: att.kind,
        path: att.path ?? '',
        name: att.name,
        size: att.size,
        mime: att.mime,
        localUri: att.uri,
      }),
    )
  }
  return segments
}

/** After upload: bind each media segment to its gateway path (segments are
 *  matched by the attachment's local uri, stable across the upload). */
function patchRowMediaPaths(
  liveId: string,
  rowId: string,
  attachments: readonly PendingAttachment[],
  pathsById: Record<string, string>,
) {
  const byUri: Record<string, string> = {}
  for (const att of attachments) {
    const p = pathsById[att.id]
    if (p) byUri[att.uri] = p
  }
  if (!Object.keys(byUri).length) return
  const s = sessionsById.get()[liveId]
  const idx = s?.messages.findIndex((m) => m.id === rowId) ?? -1
  if (!s || idx < 0) return
  const m = s.messages[idx]
  if (!m.segments?.some((seg) => seg.kind === 'media')) return
  const messages = [...s.messages]
  messages[idx] = {
    ...m,
    segments: m.segments.map((seg) =>
      // Binding the path RETIRES the localUri: its contract is send-side-only
      // ("the local file while the gateway path doesn't exist yet"), and a
      // localUri that survives into the persisted transcript renders a dead
      // cache uri after the next restart instead of the durable path.
      seg.kind === 'media' && seg.localUri && byUri[seg.localUri]
        ? { ...seg, path: byUri[seg.localUri], localUri: undefined }
        : seg,
    ),
  }
  patchSession(liveId, { messages })
}

// ── Session lifecycle ──────────────────────────────────────────────────────

export interface ResumeResult {
  sessionId: string
  storedId: string
  messages: Array<Record<string, unknown>>
}

const CREATE_COLS = 120

/**
 * Create a fresh session. NOTE: the contract is `extra="forbid"` — passing an
 * unknown key (the old `rows`) is rejected with 4000 and the call fails, so
 * only ever send keys listed in SessionCreateParams.
 */

/** Locally materialized empty drafts (e.g. model picked before first message).
 *  If the user switches/creates a project before sending any message, these
 *  re-home or reset so the first prompt still opens inside the chosen project. */
const unusedDraftStoredIds = new Set<string>()

/** session.create with an embedded-only retry: an intermittent in-process
 * dispatch race can leave the first call unanswered (hermes 0.21.3
 * embedded; see embedded/MILESTONE-5.md). The abandoned attempt stays a
 * server-side draft and is reaped. Remote machines get a single call. */
async function createSessionRpc<T>(params: Record<string, unknown>): Promise<T> {
  const gw = await getEmbeddedGateway().catch(() => null)
  const embedded = !!gw?.running && (connConfig.get()?.host ?? '').startsWith('127.0.0.1')
  const timeoutMs = embedded ? 8000 : undefined
  try {
    return await rpc<T>('session.create', params, timeoutMs)
  } catch (e) {
    if (!embedded || !(e instanceof Error) || !/timeout/i.test(e.message)) throw e
    log('warn', 'chat', 'embedded session.create timed out once; retrying')
    return await rpc<T>('session.create', params, timeoutMs)
  }
}

export async function createSession(
  title?: string,
  opts?: {
    thinker?: Thinker
    /** Background work (browser quick task, cron-like spawn): create + track
     *  the chat, but do NOT make it the app's next-boot "last session". */
    background?: boolean
  },
): Promise<ResumeResult> {
  const requestedThinker = opts?.thinker ?? thinkerAtom.get()
  const isOc = requestedThinker === 'opencode'
  // Bot Mode rule (audit: BOT-MODE.md): an ordinary chat is NEVER scoped to a
  // bot profile. A bot's only conversation is its canonical `Bot Chat`,
  // resolved/created by lib/botChat.ts through the native exact-title
  // registry (`session.create { profile, title: 'Bot Chat', hidden: true }`).
  // New chats therefore belong to the launch profile, always.
  // UI-2: a chat belongs to a project by its `cwd` (session.create has no
  // project field). Only an explicitly selected project supplies one. Home
  // deliberately omits cwd so it stays unfiled instead of being claimed by
  // the embedded runtime's workspace root.
  // Re-read projects.tree once when the selected row has no folder: the
  // embedded gateway heals phantom/stale/external project paths there.
  // OpenCode chats never mint a Hermes session (session.create) — the
  // persistent handle is local; the actual OpenCode session is minted over
  // direct HTTP by runOpencodeTurn. This keeps OpenCode usable with the
  // Hermes gateway intentionally not booted, and removes the "Not connected"
  // failure that used to hit the first send before the OC submit branch.
  const projectCwd = isOc
    ? await ensureActiveProjectCwd().catch(() => undefined)
    : await ensureActiveProjectCwd()
  if (activeProjectIdAtom.get() && !projectCwd) {
    const selected = projectsAtom.get().find((p) => p.id === activeProjectIdAtom.get())
    chatBanner.set({
      text: `Project ${selected?.name ?? activeProjectIdAtom.get()} has no usable workspace folder. This chat will open in the workspace; open the drawer to refresh and repair the project.`,
    })
  }
  let id = ''
  let storedId = ''
  let messages: Array<Record<string, unknown>> = []
  if (isOc) {
    id = `oclocal:${nid()}`
    storedId = id
  } else {
    const res = await createSessionRpc<{ session_id?: string; stored_session_id?: string; messages?: Array<Record<string, unknown>>; info?: { model?: string; provider?: string; reasoning_effort?: string } }>(
      // A create-time title is MANUAL authority server-side: it is applied at
      // the end of turn 1, clobbering the auto-title and permanently blocking
      // its upgrades. Only send one when the caller explicitly has a name;
      // "New chat" stays a client-side placeholder.
      // The gateway still gives the live agent its runtime-default cwd for file
      // tools, but omitting cwd here keeps the stored chat in Home. A selected
      // project is the only source of a persisted folder association.
      { ...(title ? { title } : {}), cols: CREATE_COLS, source: 'mobile', ...(projectCwd ? { cwd: projectCwd } : {}) },
    )
    const rpcId = res?.session_id
    if (!rpcId) throw new Error('session.create returned no id')
    noteSessionInfo(res.info)
    id = rpcId
    storedId = res.stored_session_id ?? rpcId
    messages = res.messages ?? []
  }
  // OPENCODE-MODE: a chat's brain is fixed at creation — stamp it once with
  // the thinker active right now (never re-stamped; unstamped legacy chats
  // are moch).
  stampChatThinker(storedId, requestedThinker)
  // Fire-and-forget: rememberStoredId's in-memory map update runs
  // synchronously; only the AsyncStorage write is async, and the visible
  // swap must not wait on it.
  void rememberStoredId(id, storedId)
  bindLiveId(storedId, id)
  // Show it in the drawer straight away rather than on the next session.list.
  upsertOptimisticRow(storedId, title || 'New chat', {
    project_id: newChatProjectId() ?? undefined,
    cwd: projectCwd,
  })
  sessionsById.set({ ...sessionsById.get(), [id]: makeSession(id, storedId, title) })
  // Activation is the CALLERS' job (newChat re-keys its optimistic entry,
  // ensureSession sets explicitly after its two create tails) — an
  // unconditional set here would yank the screen back on a rapid double-tap.
  // Background sessions are tracked for their transcript, but must not
  // replace what the user gets on the next cold start.
  if (!opts?.background) {
    void AsyncStorage.setItem(LAST_SESSION_KEY, storedId)
    if (!messages.length) unusedDraftStoredIds.add(storedId)
  }
  return { sessionId: id, storedId, messages }
}

/** Resume a stored session. Takes the DURABLE id (what `session.list` returns
 *  and what we persist), returns the LIVE id used for RPCs and events.
 *  Unconditional activation — only the boot path owns the screen this way.
 *  BUG-062: the exported wrapper had zero callers (boot goes through
 *  withBootPaint, switches through switchToSession) — removed; resumeShared
 *  is the primitive every path uses. */
function migrateOcLiveMaps(fromLiveId: string | undefined, toLiveId: string): boolean {
  let ocBusy = false
  if (!fromLiveId || fromLiveId === toLiveId) return ocBusy
  const turnCancel = ocTurns.get(fromLiveId)
  if (turnCancel) {
    ocTurns.delete(fromLiveId)
    ocTurns.set(toLiveId, turnCancel)
    ocBusy = true
  }
  const oldPerm = ocPermissions.get(fromLiveId)
  if (oldPerm) {
    ocPermissions.delete(fromLiveId)
    ocPermissions.set(toLiveId, oldPerm)
  }
  const oldQuestion = ocQuestions.get(fromLiveId)
  if (oldQuestion) {
    ocQuestions.delete(fromLiveId)
    ocQuestions.set(toLiveId, oldQuestion)
  }
  return ocBusy
}

/** OpenCode chats are local-only identities: no Hermes session.resume RPC.
 *  Restores/carries the entry (placeholder or prior live id), loads cached
 *  transcript + tools, and hydrates history directly over OpenCode HTTP. */
async function runLocalOcResume(storedId: string): Promise<ResumeResult> {
  const oldLive = liveIdFor(storedId)
  const id = oldLive ?? storedId
  const pendKey = `pending:${storedId}`
  const before = sessionsById.get()
  const prev =
    (oldLive ? before[oldLive] : undefined) ??
    before[pendKey] ??
    before[id] ??
    Object.values(before).find((x) => x.storedId === storedId && x.id !== id)
  void rememberStoredId(id, storedId)
  bindLiveId(storedId, id)
  const next = { ...sessionsById.get() }
  const pend = { ...pendingBySession.get() }
  let pendDirty = false
  const staleKeys = new Set<string>([pendKey])
  if (oldLive && oldLive !== id) staleKeys.add(oldLive)
  for (const k of staleKeys) {
    if (k === id) continue
    if (next[k]) delete next[k]
    if (pend[k]) {
      delete pend[k]
      pendDirty = true
    }
  }
  const ocBusy = migrateOcLiveMaps(oldLive, id)
  next[id] = {
    ...(prev ?? makeSession(id, storedId)),
    id,
    storedId,
    detached: false,
    provisional: false,
    busy: ocBusy || !!prev?.busy,
  }
  sessionsById.set(next)
  if (pendDirty) pendingBySession.set(pend)
  const cur = activeSession.get()
  if (cur === oldLive || cur === pendKey) activeSession.set(id)
  await loadCachedTools(storedId)
  await loadCachedTranscript(storedId)
  if (!ocBusy) {
    void hydrateOcHistory(id, { force: !!(sessionsById.get()[id]?.messages.length) }).catch(() => {})
  }
  maybeFlushQueue(id)
  setSessionLoading(storedId, false)
  return { sessionId: id, storedId, messages: [] }
}

async function runResume(storedId: string, profile?: string): Promise<ResumeResult> {
  if (thinkerForChat(storedId) === 'opencode') return runLocalOcResume(storedId)
  // A bot chat / bot task session lives in THAT profile's state.db. Callers
  // like boot paint and notification taps have no profile argument, so fall
  // back to the profile we recorded when the chat was first opened.
  const scoped = profile?.trim() || (await profileForServerOnlySession(storedId))
  const res = await rpc<{ session_id?: string; stored_session_id?: string; messages?: Array<Record<string, unknown>>; inflight?: ServerInflightTurn | null; info?: { model?: string; provider?: string; reasoning_effort?: string }; running?: boolean; status?: string }>(
    'session.resume',
    { session_id: storedId, cols: CREATE_COLS, ...(scoped ? { profile: scoped } : {}) },
  )
  const id = res?.session_id
  if (!id) throw new Error('session.resume returned no id')
  noteSessionInfo(res.info)
  const newStored = res.stored_session_id ?? storedId
  // Pre-bind state: the entry to carry over lives under the OLD live id (or
  // the optimistic placeholder), and bindLiveId below would overwrite the
  // very lookup that finds it.
  const oldLive = liveIdFor(newStored)
  const before = sessionsById.get()
  const prev = (oldLive ? before[oldLive] : undefined) ?? before[`pending:${storedId}`] ?? before[`pending:${newStored}`]
  void rememberStoredId(id, newStored)
  bindLiveId(newStored, id)

  // ONE synchronous merge — no await between the delete and the re-point:
  // `view` is `(id && map[id]) || EMPTY`, so straddling an await would blank
  // the chat screen for a frame. The placeholder keys are deleted here too
  // (they'd otherwise live forever as ghost duplicates of the merged entry —
  // double drawer rows, bogus liveIdOf hits) and the questions filed under
  // them are dropped: the backend replays open questions under the new live
  // id (the `replayed` flag exists for exactly that).
  const pendKey = `pending:${storedId}`
  const pendKey2 = `pending:${newStored}`
  const next = { ...sessionsById.get() }
  const pend = { ...pendingBySession.get() }
  let pendDirty = false
  for (const k of [oldLive, pendKey, pendKey2]) {
    if (!k || k === id) continue
    if (next[k]) delete next[k]
    if (pend[k]) {
      delete pend[k]
      pendDirty = true
    }
  }
  // Carry messages/tools/todos/title/usage/busy over from the previous
  // entry — a rotated live id must not land on an empty 'New chat' state.
  // For OpenCode chats the Hermes gateway's `res.running` is always false
  // because the turn runs directly against OpenCode; preserve local OC busy
  // and migrate live cancellers across the rotated id.
  const isOcChat = thinkerForChat(newStored) === 'opencode'
  const ocBusy = migrateOcLiveMaps(oldLive, id)
  next[id] = {
    ...(prev ?? makeSession(id, newStored)),
    id,
    storedId: newStored,
    detached: false,
    provisional: false,
    // BUG-084: the resume payload reports whether a turn is mid-flight —
    // trust it. The client only ever set busy from its OWN sends, so a cold
    // re-entry (app restart / deep link / cold drawer row) into a running
    // chat rendered fully idle — no stop button, no live tool footer, no
    // drawer busy dot — until the next text delta. Older gateways omit the
    // field: keep the carried-over entry's value instead of forcing idle.
    busy: isOcChat
      ? (ocBusy || !!prev?.busy)
      : (typeof res.running === 'boolean' ? res.running : (prev?.busy ?? false)),
  }
  sessionsById.set(next)
  if (pendDirty) pendingBySession.set(pend)
  // Guarded re-point: only move the screen if the user is still looking at
  // this chat (its old live entry or its placeholder). A resume racing a
  // newer tap must never yank them back.
  const cur = activeSession.get()
  if (cur === oldLive || cur === pendKey || cur === pendKey2) activeSession.set(id)

  if (res.messages?.length || res.inflight) {
    // Restore the device-persisted tool log BEFORE applyHistory — its
    // persist would otherwise write the blob back with an empty tools list
    // and erase the log on every restart. Server history carries no tool
    // log; this line is what makes the collapsed chip survive a restart.
    await loadCachedTools(newStored)
    applyHistory(id, res.messages ?? [], res.inflight)
  } else {
    await loadCachedTranscript(newStored)
    if (isOcChat && !ocBusy) {
      void hydrateOcHistory(id, { force: !!(sessionsById.get()[id]?.messages.length) }).catch(() => {})
    }
  }
  // Extra call is safe by construction: its busy/detached/pending guards
  // return unless this chat actually has a queued message and an idle handle.
  maybeFlushQueue(id)
  // Resume finished — whatever it painted (server history, or a lazy empty
  // session whose cached transcript just hydrated) is the real content now.
  setSessionLoading(storedId, false)
  setSessionLoading(newStored, false)
  return { sessionId: id, storedId: newStored, messages: res.messages ?? [] }
}

// One shared in-flight resume per stored id: a switch, a send racing the
// switch window, and the boot/deep-link paths must all await the SAME
// session.resume RPC — a second concurrent resume mints a second live
// handle and splits the history between them. Load-bearing, not an
// optimization.
const inflightResumes = new Map<string, Promise<ResumeResult>>()

/** Shared, deduped resume core — the one primitive every path that needs a
 *  live handle for a stored id goes through. */
/** Shared, deduped resume core — the one primitive every path that needs a
 *  live handle for a stored id goes through. Exported for surface-agnostic
 *  callers that must resolve a live id before a live-session RPC (BUG-006
 *  rename). */
export function resumeShared(storedId: string, opts?: { profile?: string }): Promise<ResumeResult> {
  // A stored id is unique per profile database but a task session opened from
  // the Bot screen resumes under that profile's HERMES_HOME; key the sharing
  // map by both so a launch-profile resume can never hand back a bot-profile
  // handle (or vice versa).
  const profile = opts?.profile?.trim() || ''
  const key = profile ? `${profile}\u0000${storedId}` : storedId
  const inflight = inflightResumes.get(key)
  if (inflight) return inflight
  const p = runResume(storedId, profile || undefined).finally(() => {
    if (inflightResumes.get(key) === p) inflightResumes.delete(key)
  })
  inflightResumes.set(key, p)
  return p
}

/** Boot paint for a stored id: seed the placeholder + cached transcript and
 *  activate NOW, then resume — the screen shows the cached conversation
 *  before connect/resume completes, and the real live entry takes over when
 *  the RPC lands. */
async function withBootPaint(stored: string): Promise<ResumeResult> {
  const key = seedPlaceholder(stored)
  activeSession.set(key)
  setSessionLoading(stored, true)
  void loadCachedTranscript(stored)
  const r = await resumeShared(stored).catch((err: unknown) => {
    setSessionLoading(stored, false)
    throw err
  })
  // Unconditional: this path only runs with nothing else active — it owns
  // the screen by definition.
  activeSession.set(r.sessionId)
  clearAttention(r.storedId)
  void AsyncStorage.setItem(LAST_SESSION_KEY, r.storedId)
  return r
}

/** Boot: restore the last session, or create one. Safe to call repeatedly. */
export async function ensureSession(opts?: { create?: boolean }): Promise<string> {
  // BUG-013: look-only surfaces (the Models tab) pass create:false — merely
  // VISITING them must not mint a server-side session for an unsent chat
  // (the local-only invariant the chat screen deliberately upholds). They
  // get the provisional/live id or '' and skip session-scoped reads.
  const create = opts?.create !== false
  const current = activeSession.get()
  if (current) {
    const state = sessionsById.get()[current]
    // The optimistic new-chat window: creation is DEFERRED to the first
    // real action (send / model pick) — an unsent chat never exists on the
    // server and never shows in the saved list.
    if (state?.provisional) {
      if (!create) return current
      // BH-000018: reuse only THIS window's in-flight create (keyed by its
      // temp id) — the old global made a send in a second new-chat window
      // resolve to (and land in) the first window's session.
      return await createForWindow(current)
    }
    // A released session still has a usable stored id — bring it back rather
    // than letting the next send fail against a dead handle.
    if (state?.detached && state.storedId) {
      try {
        const sessionId = await resumeOrRecoverOc(state.storedId)
        // Guarded: only re-point the screen if this chat is still the one on
        // it when the resume lands (the send still targets sessionId).
        const resolvedStored = sessionsById.get()[sessionId]?.storedId
        if (resolvedStored && activeStoredId.get() === resolvedStored) activeSession.set(sessionId)
        return sessionId
      } catch (err) {
        // BUG-014: reattach failed (dead stored id after a serve reinstall,
        // or a resume-specific error). Silently minting a fresh session and
        // switching to it HIJACKED the screen mid-look AND rerouted the
        // in-flight send into an empty chat with the real error swallowed.
        // Fail loudly instead: sendPrompt's catch marks the user row failed
        // with THIS error and the user stays on the chat they were reading.
        log('warn', 'chat', `could not reattach released session: ${String(err)}`)
        throw err instanceof Error ? err : new Error(String(err))
      }
    }
    return current
  }

  if (!storedIdMapLoaded) await loadStoredIdMap()

  // A pending deep-link (notification/toast tap) resumes its ONE session;
  // a plain cold boot does NOT — the screen gets a local new chat instead
  // (openLocalChatIfNeeded), and the session is only created on first send.
  const po = pendingOpenStoredId.get()
  if (po && Date.now() - po.at <= 60_000) {
    pendingOpenStoredId.set(null)
    try {
      return (await withBootPaint(po.storedId)).sessionId
    } catch {
      /* fall through to a fresh chat */
    }
  }
  // BUG-013: nothing active and creating is off — report "none" instead of
  // minting a session for a surface that was merely visited.
  if (!create) return ''
  const r = await createSession()
  activeSession.set(r.sessionId)
  return r.sessionId
}

/**
 * The live id RPC-bearing callers should use RIGHT NOW: resolves the
 * optimistic windows (new-chat create, detached/placeholder switch) to a
 * real live id, awaiting the shared create/resume so no second RPC mints a
 * second handle. Throws when the window's RPC already failed.
 */
export async function activeLiveId(): Promise<string> {
  const cur = activeSession.get()
  const state = cur ? sessionsById.get()[cur] : undefined
  if (state?.provisional) {
    // BH-000018: keyed by THIS window's temp id — never adopt another
    // window's create. (The old global let a surface opened in window 2 —
    // e.g. the model picker's open-path fetch — silently target window 1's
    // brand-new session.)
    const inflight = inflightCreates.get(cur!)
    if (!inflight) throw new Error('New chat is not ready')
    return await inflight
  }
  if (state?.detached && state.storedId) {
    return await resumeOrRecoverOc(state.storedId)
  }
  if (cur) return cur
  return ensureSession()
}

// In-flight session.create per provisional window, keyed by the window's
// temp id (BH-000018). The old single global made every window share
// whichever create happened to be in flight: send in a second new-chat
// window awaited the FIRST window's create, so the message landed in the
// first window's session while the screen stayed on the (now empty) second
// window. Contract: an entry is created for — and only ever adopted by —
// ITS window; newChat's sweep drops a swept window's entry (an abandoned
// window's create must never be adopted), and each entry removes itself in
// its create's finally.
const inflightCreates = new Map<string, Promise<string>>()

/** Get-or-start THIS provisional window's keyed create — the single seam
 *  both ensureSession and the outbox flush's origin routing (BH-000019)
 *  resolve through, so nothing can adopt another window's create or mint a
 *  second one for a window that already has one in flight. */
function createForWindow(tempId: string): Promise<string> {
  const existing = inflightCreates.get(tempId)
  if (existing) return existing
  const pseudo = sessionsById.get()[tempId]?.storedId ?? ''
  const p = runNewChat(tempId, pseudo).finally(() => {
    if (inflightCreates.get(tempId) === p) inflightCreates.delete(tempId)
  })
  inflightCreates.set(tempId, p)
  return p
}

/**
 * New chat, optimistically: the screen swaps to a placeholder THIS tick and
 * session.create runs in the background. The placeholder's pseudo stored id
 * (`new:…`) keys drafts/attention/sidebar-highlight for the window; on
 * success everything re-keys to the real ids in ONE synchronous set, so a
 * message typed and sent during the window lands in the NEW chat, never the
 * old one. Resolves to the real live id.
 */
export function newChat(): Promise<string> {
  chatBanner.set(null)
  // A new chat belongs to the launch identity: leaving a bot's Bot Chat for a
  // fresh conversation is a switch back to Moch, never "a new session in the
  // bot" (bots are identities, not session folders).
  void setActiveBot(null)
  // Sweep dead provisional windows (a failed create kept around for its
  // banner, a superseded double-tap) so they can't linger as ghost entries.
  const mapNow = sessionsById.get()
  const dead = Object.keys(mapNow).filter((k) => mapNow[k].provisional)
  if (dead.length) {
    const swept = { ...mapNow }
    const pend = { ...pendingBySession.get() }
    let pendDirty = false
    for (const k of dead) {
      delete swept[k]
      // BH-000018: a swept window is abandoned — its in-flight create (if
      // any) must never be adopted by a later window; drop the keyed entry
      // so nothing awaits or lands in it.
      inflightCreates.delete(k)
      if (pend[k]) {
        delete pend[k]
        pendDirty = true
      }
    }
    sessionsById.set(swept)
    if (pendDirty) pendingBySession.set(pend)
  }
  const tempId = `pending:new:${nid()}`
  const pseudo = `new:${nid()}`
  sessionsById.set({ ...sessionsById.get(), [tempId]: { ...makeSession(tempId, pseudo), provisional: true } })
  activeSession.set(tempId)
  // Mascot greeting — latched by the hook at land time (activeSession ===
  // tempId right here), so it plays its full loop across runNewChat's re-key.
  mochiMoment.set({ kind: 'greeting', sid: tempId, at: Date.now() })
  // Fully LOCAL: no session.create until the first message (ensureSession
  // starts runNewChat then). An unsent new chat must not exist on the
  // server, and must not appear in the saved-chats list.
  return Promise.resolve(tempId)
}

/** Open the local new-chat window when the screen is staring at nothing —
 *  cold boot, a backend switch's cache purge. Skips when a chat is already
 *  on screen, a notification deep-link is pending, or a resume is in flight
 *  (opening over a landing resume would steal the screen). */
export function openLocalChatIfNeeded(): void {
  if (activeSession.get()) return
  const po = pendingOpenStoredId.get()
  if (po && Date.now() - po.at <= 60_000) return
  if (inflightResumes.size > 0) return
  void newChat().catch(() => {})
}

/** Background half of `newChat`: create the session, then re-key the
 *  placeholder to the real ids in one synchronous set (see newChat). */
async function runNewChat(tempId: string, pseudo: string): Promise<string> {
  try {
    const r = await createSession()
    // Re-key in ONE synchronous set: overlay whatever createSession seeded
    // with anything typed into the placeholder during the window.
    const map = sessionsById.get()
    const temp = map[tempId]
    const real = map[r.sessionId]
    const next = { ...map }
    delete next[tempId]
    next[r.sessionId] = {
      ...(real ?? makeSession(r.sessionId, r.storedId, 'New chat')),
      ...(temp ? { messages: temp.messages, tools: temp.tools, todos: temp.todos } : {}),
      title: temp?.title && temp.title !== 'New chat' ? temp.title : (real?.title ?? 'New chat'),
      id: r.sessionId,
      storedId: r.storedId,
      provisional: false,
    }
    sessionsById.set(next)
    const pend = { ...pendingBySession.get() }
    if (pend[tempId]) {
      // Questions filed under the temp key (backend omitted session_id)
      // are replayed under the real id; drop the orphan.
      delete pend[tempId]
      pendingBySession.set(pend)
    }
    if (activeSession.get() === tempId) activeSession.set(r.sessionId)
    // Migrate stored-keyed side state off the pseudo id: drafts, and the
    // queue (empty in practice for a fresh chat — migrate anyway).
    const d = draftFor(pseudo)
    if (d) {
      setDraft(r.storedId, d)
      clearDraft(pseudo)
    }
    for (const q of queueFor(pseudo)) enqueueSend(r.storedId, q.text)
    clearSendQueue(pseudo)
    return r.sessionId
  } catch (err) {
    chatBanner.set({
      text: "Couldn't start this chat — tap to retry",
      retry: () => {
        chatBanner.set(null)
        void newChat().catch(() => {})
      },
    })
    // Keep the placeholder while the user is still on it (the banner
    // retries); drop it if they moved on, so it can't ghost the drawer.
    const map = sessionsById.get()
    if (map[tempId] && activeSession.get() !== tempId) {
      const next = { ...map }
      delete next[tempId]
      sessionsById.set(next)
    }
    const pend = { ...pendingBySession.get() }
    if (pend[tempId]) {
      delete pend[tempId]
      pendingBySession.set(pend)
    }
    throw err
  }
}

/** Deterministic placeholder key for a not-yet-resumed chat — deterministic
 *  so a double-tap (or boot + deep-link racing) reuses ONE entry, and
 *  idempotent so it never clobbers messages already hydrated into it. */
function seedPlaceholder(storedId: string, preferredTitle?: string): string {
  const key = `pending:${storedId}`
  const map = sessionsById.get()
  if (map[key]) {
    if (preferredTitle && (!map[key].title || map[key].title === 'New chat')) {
      sessionsById.set({ ...map, [key]: { ...map[key], title: preferredTitle } })
    }
    return key
  }
  const row = sessionRows.get().find((r) => r.id === storedId)
  // detached: the live handle doesn't exist yet — a send during the window
  // quietly resumes through the shared core instead of firing a second RPC.
  sessionsById.set({
    ...map,
    [key]: {
      ...makeSession(key, storedId, row?.title || preferredTitle || 'New chat', toMs(row?.started_at) || Date.now()),
      detached: true,
    },
  })
  return key
}

const inflightOcRecovers = new Map<string, Promise<string>>()

/**
 * Re-bind an OpenCode-backed chat whose lazy Hermes spine was never persisted
 * in state.db (so `session.resume` answers "session not found" after an app/
 * runtime restart). Creates a fresh Hermes spine and migrates the transcript,
 * OpenCode session mapping, model pick, draft, queue, and live UI focus
 * without ever falling back to `newChat()`.
 */
async function runRecoverOcSpine(oldStoredId: string, ocId: string, preferredTitle?: string): Promise<string> {
  const initialKey = entryKeyFor(oldStoredId)
  const initial = sessionsById.get()[initialKey]
  const titleHint =
    (preferredTitle && preferredTitle !== 'New chat' ? preferredTitle : undefined) ??
    (initial?.title && initial.title !== 'New chat' ? initial.title : undefined)
  const r = await createSession(titleHint, { thinker: 'opencode' })
  // Force-stamp 'opencode' even if global thinkerAtom switched in the meantime.
  chatThinkers.set(r.storedId, 'opencode')
  persistChatThinkers()
  await ocRememberSession(r.storedId, ocId)
  await ocForgetSession(oldStoredId)
  const oldPick = await ocPickFor(oldStoredId).catch(() => null)
  if (oldPick) await rememberOcPick(r.storedId, oldPick)
  const d = draftFor(oldStoredId)
  if (d) {
    setDraft(r.storedId, d)
    clearDraft(oldStoredId)
  }
  for (const q of queueFor(oldStoredId)) {
    const movedAttachments = takeQueuedAttachments(q.id)
    const nextItem = enqueueSend(r.storedId, q.text, { allowEmpty: movedAttachments.length > 0 })
    if (nextItem && movedAttachments.length) setQueuedAttachments(nextItem.id, movedAttachments)
  }
  clearSendQueue(oldStoredId)

  const oldLive = liveIdFor(oldStoredId)
  const pendKey = `pending:${oldStoredId}`
  const mapNow = sessionsById.get()
  const prev =
    (oldLive ? mapNow[oldLive] : undefined) ??
    mapNow[pendKey] ??
    Object.values(mapNow).find((x) => x.storedId === oldStoredId && x.id !== r.sessionId)
  const fromIds = [oldLive, pendKey, prev?.id].filter((x): x is string => !!x && x !== r.sessionId)
  let ocBusy = false
  for (const fid of fromIds) {
    if (migrateOcLiveMaps(fid, r.sessionId)) ocBusy = true
  }

  const next = { ...mapNow }
  const pend = { ...pendingBySession.get() }
  let pendDirty = false
  for (const fid of fromIds) {
    if (next[fid]) delete next[fid]
    if (pend[fid]) {
      delete pend[fid]
      pendDirty = true
    }
  }
  const resolvedTitle =
    (prev?.title && prev.title !== 'New chat' ? prev.title : undefined) ??
    titleHint ??
    next[r.sessionId]?.title ??
    'New chat'
  next[r.sessionId] = {
    ...(next[r.sessionId] ?? makeSession(r.sessionId, r.storedId, resolvedTitle)),
    ...(prev
      ? {
          messages: prev.messages,
          tools: prev.tools,
          todos: prev.todos,
          usage: prev.usage,
          createdAtMs: prev.createdAtMs,
          busy: ocBusy || prev.busy,
        }
      : {}),
    id: r.sessionId,
    storedId: r.storedId,
    title: resolvedTitle,
    detached: false,
    provisional: false,
  }
  sessionsById.set(next)
  if (pendDirty) pendingBySession.set(pend)
  const curActive = activeSession.get()
  if (curActive && fromIds.includes(curActive)) {
    activeSession.set(r.sessionId)
    void AsyncStorage.setItem(LAST_SESSION_KEY, r.storedId)
  }
  ocHydrated.delete(oldStoredId)
  setSessionLoading(oldStoredId, false)
  setSessionLoading(r.storedId, false)
  void dropCachedTranscript(oldStoredId)
  schedulePersist(r.sessionId)
  return r.sessionId
}

function recoverOcSpine(oldStoredId: string, ocId: string, preferredTitle?: string): Promise<string> {
  const inflight = inflightOcRecovers.get(oldStoredId)
  if (inflight) return inflight
  const p = runRecoverOcSpine(oldStoredId, ocId, preferredTitle).finally(() => {
    if (inflightOcRecovers.get(oldStoredId) === p) inflightOcRecovers.delete(oldStoredId)
  })
  inflightOcRecovers.set(oldStoredId, p)
  return p
}

async function resumeOrRecoverOc(storedId: string, preferredTitle?: string): Promise<string> {
  try {
    return (await resumeShared(storedId)).sessionId
  } catch (err) {
    if (isSessionNotFound(err)) {
      const ocId = await ocSessionFor(storedId).catch(() => null)
      if (ocId) return await recoverOcSpine(storedId, ocId, preferredTitle)
    }
    throw err
  }
}

/**
 * Switch the chat screen to a session the user picked — optimistically, in
 * the tap tick. An in-memory hit reuses the whole entry (busy/tools/todos
 * ride along); a cold row seeds a placeholder carrying the row's title and
 * hydrates the cached transcript while the shared resume runs. Activation
 * when the RPC lands is guarded (only if this chat is still on screen), so a
 * rapid A→B tap is never yanked back to A. Server history REPLACES the
 * cached array wholesale (no duplicates); the cache survives only on a lazy
 * session whose resume returns no messages.
 */
export function switchToSession(storedId: string): Promise<string> {
  unusedDraftStoredIds.delete(storedId)
  chatBanner.set(null)
  // An ordinary saved chat (drawer, notification deep-link) is the launch
  // profile's conversation, not a bot's — drop the bot view marker so the
  // chat surface stops labeling it as a bot chat.
  void setActiveBot(null)
  // Already there (a detached active chat falls through — the tap
  // re-attaches it).
  const curId = activeSession.get()
  const cur = curId ? sessionsById.get()[curId] : undefined
  if (cur && cur.storedId === storedId && !cur.detached && !cur.provisional) {
    clearAttention(storedId)
    return Promise.resolve(curId!)
  }
  const failSwitch = () => {
    chatBanner.set({
      text: "Couldn't open this chat — tap to retry",
      retry: () => {
        chatBanner.set(null)
        void switchToSession(storedId).catch(() => {})
      },
    })
  }
  const settle = (r: ResumeResult) => {
    // Guarded activation: the user may already have tapped a different chat.
    if (activeStoredId.get() === r.storedId) activeSession.set(r.sessionId)
    // The server may have re-pointed the stored id — persist what it
    // actually returned, not what we tapped.
    void AsyncStorage.setItem(LAST_SESSION_KEY, r.storedId)
    return r.sessionId
  }
  // In-memory hit: the whole entry is reused, so busy state, the tool log,
  // todos and scroll survive the switch; the resume is just a handle/history
  // refresh in the background.
  const live = liveIdFor(storedId)
  const hit = live ? sessionsById.get()[live] : undefined
  if (hit) {
    activeSession.set(live!)
    clearAttention(storedId)
    // A reused entry with content paints instantly; only an empty one
    // (detached, cache missed) needs the loading state while resume runs.
    setSessionLoading(storedId, !hit.messages.length)
    void AsyncStorage.setItem(LAST_SESSION_KEY, storedId)
    return resumeShared(storedId)
      .then(settle)
      .catch(async (err: unknown) => {
        if (hit.detached && isSessionNotFound(err)) {
          const ocId = await ocSessionFor(storedId).catch(() => null)
          if (ocId) {
            try {
              const recovered = await recoverOcSpine(storedId, ocId)
              if (!sessionsById.get()[recovered]?.busy) {
                void hydrateOcHistory(recovered, { force: !!(sessionsById.get()[recovered]?.messages.length) }).catch(() => {})
              }
              return recovered
            } catch {
              // Keep the OpenCode entry usable offline / via OpenCode HTTP.
            }
          }
        }
        // A detached hit that cannot re-attach leaves the user on a dead
        // transcript — banner it. A live hit only missed a refresh; the
        // offline banner already covers a dropped connection.
        setSessionLoading(storedId, false)
        if (hit.detached) failSwitch()
        throw err
      })
  }
  // Cold row: placeholder NOW, cached transcript hydrating, one shared resume.
  const key = seedPlaceholder(storedId)
  activeSession.set(key)
  clearAttention(storedId)
  setSessionLoading(storedId, true)
  void AsyncStorage.setItem(LAST_SESSION_KEY, storedId)
  void loadCachedTranscript(storedId)
  return resumeShared(storedId)
    .then(settle)
    .catch(async (err: unknown) => {
      setSessionLoading(storedId, false)
      if (isSessionNotFound(err)) {
        const ocId = await ocSessionFor(storedId).catch(() => null)
        if (ocId) {
          // An OpenCode chat whose lazy Hermes spine was never written to
          // state.db is NOT deleted — keep it open and rebind its spine.
          try {
            const recovered = await recoverOcSpine(storedId, ocId)
            if (!sessionsById.get()[recovered]?.busy) {
              void hydrateOcHistory(recovered, { force: !!(sessionsById.get()[recovered]?.messages.length) }).catch(() => {})
            }
            return recovered
          } catch {
            const curKey = entryKeyFor(storedId)
            if (!sessionsById.get()[curKey]?.busy) {
              void hydrateOcHistory(curKey, { force: true }).catch(() => {})
            }
            return curKey
          }
        }
        // BUG-029: the target doesn't exist (deleted elsewhere, stale
        // notification). The placeholder would otherwise sit under a
        // forever-failing retry banner — fall back to a local new chat
        // instead; the reconciliation sweep drops the placeholder.
        const fresh = await newChat().catch(() => '')
        return fresh || activeSession.get() || ''
      }
      // Keep the placeholder — it holds the cached transcript, so offline
      // reading still works; the banner offers the retry.
      failSwitch()
      throw err
    })
}

/**
 * Synchronously pre-activate a known stored session on the UI before a network
 * resume completes (used by fast bot/session switching so the screen swaps in
 * frame 0 without awaiting RPCs). Does NOT clear `activeBot`.
 */
export function primeBotSession(storedId: string, profile?: string, title = 'Bot Chat'): string {
  chatBanner.set(null)
  if (profile?.trim()) trackServerOnlySession(storedId, profile.trim())
  const curId = activeSession.get()
  const cur = curId ? sessionsById.get()[curId] : undefined
  if (cur && cur.storedId === storedId && !cur.provisional) {
    clearAttention(storedId)
    return curId!
  }
  const live = liveIdFor(storedId)
  const hit = live ? sessionsById.get()[live] : undefined
  if (hit) {
    activeSession.set(live!)
    clearAttention(storedId)
    setSessionLoading(storedId, !hit.messages.length)
    return live!
  }
  const key = seedPlaceholder(storedId)
  const map = sessionsById.get()
  if (map[key] && (map[key].title === 'New chat' || !map[key].title) && title) {
    sessionsById.set({ ...map, [key]: { ...map[key], title } })
  }
  activeSession.set(key)
  clearAttention(storedId)
  setSessionLoading(storedId, true)
  void loadCachedTranscript(storedId)
  return key
}

/**
 * Open a session that lives on a NON-launch profile — a bot's Hermes-side task
 * session. Bot Mode rule: these are separate task sessions, never the
 * canonical Bot Chat; they open as ordinary chats on the launch identity
 * (bot pill cleared) and are protected from the launch-list prune. `banner`
 * tells the user which bot the task belongs to.
 */
export async function openServerSession(
  storedId: string,
  opts?: { profile?: string; banner?: string },
): Promise<string> {
  chatBanner.set(opts?.banner ? { text: opts.banner } : null)
  void setActiveBot(null)
  const profile = opts?.profile?.trim() || undefined
  if (profile) trackServerOnlySession(storedId, profile)
  const live = liveIdFor(storedId)
  const hit = live ? sessionsById.get()[live] : undefined
  if (hit) {
    activeSession.set(live!)
    clearAttention(storedId)
    setSessionLoading(storedId, !hit.messages.length)
  } else {
    const key = seedPlaceholder(storedId)
    activeSession.set(key)
    clearAttention(storedId)
    setSessionLoading(storedId, true)
    void loadCachedTranscript(storedId)
  }
  const r = await resumeShared(storedId, profile ? { profile } : undefined)
  trackServerOnlySession(r.storedId, profile)
  if (activeStoredId.get() === r.storedId || !activeSession.get()) {
    activeSession.set(r.sessionId)
  }
  clearAttention(r.storedId)
  void AsyncStorage.setItem(LAST_SESSION_KEY, r.storedId)
  return r.sessionId
}

/** Forget a session locally (backend delete is the caller's job). */
export async function forgetSession(liveId: string) {
  const stored = sessionsById.get()[liveId]?.storedId
  if (stored) {
    serverOnlyStoredIds.delete(stored)
    if (serverOnlyProfiles.delete(stored)) persistServerOnlyProfiles()
  }
  const map = { ...sessionsById.get() }
  delete map[liveId]
  sessionsById.set(map)
  const pend = { ...pendingBySession.get() }
  delete pend[liveId]
  pendingBySession.set(pend)
  delete storedIdMap[liveId]
  if (stored && !isPseudoStoredId(stored)) {
    // Cancel the debounced transcript write before dropping the keys (its
    // fire-time re-read would no-op anyway once the entry is gone, but don't
    // leave it armed).
    const t = persistTimers.get(stored)
    if (t) {
      clearTimeout(t)
      persistTimers.delete(stored)
    }
    clearAttention(stored)
    clearDraft(stored)
    // BUG-033: the queued sends' attachments ride a memory map keyed by
    // queued id — drop them with the queue or they leak for the process
    // lifetime.
    for (const q of sendQueue.get()[stored] ?? []) queuedAttachments.delete(q.id)
    clearSendQueue(stored)
    setSessionLoading(stored, false)
    // Must drop the STORED-keyed v2 entry (and the legacy v1s) or a deleted
    // chat keeps its transcript in AsyncStorage forever. Runs before the map
    // scrub below — the sweep inside uses the live→stored pairs to find
    // legacy keys.
    await dropCachedTranscript(stored)
    // Rotation typically left several live ids mapped here; scrub them all.
    for (const [live, st] of Object.entries(storedIdMap)) {
      if (st === stored) delete storedIdMap[live]
    }
  } else {
    await dropCachedTranscript(stored ?? liveId)
  }
  try {
    await AsyncStorage.setItem(STORED_ID_MAP_KEY, JSON.stringify(storedIdMap))
  } catch {
    /* best effort */
  }
  if (activeSession.get() === liveId) activeSession.set(null)
}

/** Forget every local cache for chats the gateway cascaded with a project. */
export async function forgetStoredSessions(storedIds: readonly string[]): Promise<boolean> {
  const ids = new Set(storedIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))
  if (!ids.size) return false
  if (!storedIdMapLoaded) await loadStoredIdMap()

  const liveEntries = Object.entries(sessionsById.get()).filter(([, session]) => ids.has(session.storedId))
  const activeWasDeleted = liveEntries.some(([liveId]) => activeSession.get() === liveId)
  const liveStoredIds = new Set(liveEntries.map(([, session]) => session.storedId))
  for (const [liveId] of liveEntries) {
    try {
      await forgetSession(liveId)
    } catch (err) {
      log('warn', 'chat', `local cleanup failed for deleted chat ${liveId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  let serverOnlyChanged = false
  for (const id of ids) {
    if (serverOnlyStoredIds.delete(id) || serverOnlyProfiles.has(id)) serverOnlyChanged = true
    serverOnlyProfiles.delete(id)
    unusedDraftStoredIds.delete(id)
    clearAttention(id)
    clearDraft(id)
    clearSendQueue(id)
    setSessionLoading(id, false)
    if (!liveStoredIds.has(id)) {
      try {
        await dropCachedTranscript(id)
      } catch {
        /* server history is deleted; cache cleanup is best-effort */
      }
    }
  }
  if (serverOnlyChanged) persistServerOnlyProfiles()

  let storedMapChanged = false
  for (const [liveId, storedId] of Object.entries(storedIdMap)) {
    if (!ids.has(storedId)) continue
    delete storedIdMap[liveId]
    storedMapChanged = true
  }
  if (storedMapChanged) {
    try {
      await AsyncStorage.setItem(STORED_ID_MAP_KEY, JSON.stringify(storedIdMap))
    } catch {
      /* best effort */
    }
  }

  sessionRows.set(sessionRows.get().filter((row) => !ids.has(row.id)))
  return activeWasDeleted
}

/**
 * Wipe every session-scoped cache this module owns — the backend-switch
 * companion of forgetSession (backendIdentity.ts drives it): stored ids are
 * only meaningful to the backend that minted them, so transcripts, the
 * stored-id map and the last-session pointer from another machine must never
 * hydrate here. In-memory stores reset BEFORE the storage purge, or armed
 * persist debounces would re-write the old blobs from memory (the
 * forgetSession ordering). SAFE to drop wholesale: server history re-hydrates
 * on resume (applyHistory replaces messages; the cache only survives a lazy
 * session) — the device-local tool log is the only real loss.
 */
export async function resetSessionCaches(): Promise<void> {
  for (const t of persistTimers.values()) clearTimeout(t)
  persistTimers.clear()
  // Resumes keyed by old stored ids must not land their merge after the wipe;
  // likewise creates keyed by old provisional windows (BH-000018) must not
  // re-key entries into the fresh map.
  inflightResumes.clear()
  inflightCreates.clear()
  sessionsById.set({})
  activeSession.set(null)
  sessionLoadings.set({})
  pendingBySession.set({})
  storedIdMap = {}
  // BUG-033: UI residue the old reset skipped — a stale "Couldn't open this
  // chat" banner (its retry closure targets the PREVIOUS machine's stored
  // id), buffered stream deltas, queued-send attachments, and the mascot
  // moment all survived a backend switch.
  chatBanner.set(null)
  mochiMoment.set(null)
  streamBufs.clear()
  queuedAttachments.clear()
  // OpenCode mode residue: cancellers for turns whose chat entries just died
  // (their pumps must not keep writing into the wiped map), plus the
  // permission ask and hydration marks keyed by them.
  for (const cancel of ocTurns.values()) cancel()
  ocTurns.clear()
  ocPermissions.clear()
  ocPermissionLive.set(null)
  ocQuestions.clear()
  ocQuestionLive.set(null)
  ocHydrated.clear()
  // storedIdMapLoaded stays true: the map is genuinely empty now, and
  // rememberStoredId repopulates it on the next create/resume/info event.
  try {
    // Prefix sweep catches every vintage: stored-keyed `.v2`, the interim
    // stored-keyed `.v1`, and legacy live-keyed `.v1` blobs.
    const keys = await AsyncStorage.getAllKeys()
    const stale = keys.filter((k) => k.startsWith('hermes.transcript.'))
    await AsyncStorage.multiRemove([...stale, LAST_SESSION_KEY, STORED_ID_MAP_KEY])
  } catch {
    /* best effort */
  }
}

/** Append a message the app produced itself (e.g. slash command output).
 *  `cmd` labels a command-output card; it rides the message object (and the
 *  persistence envelope, which stores whole messages) write-once. */
export function pushLocalMessage(text: string, role: 'user' | 'assistant' = 'assistant', cmd?: CommandMeta, targetSid?: string) {
  const t = text.trim()
  if (!t) return
  // BUG-015: an explicit target wins — the active chat may have changed
  // while the command's RPC was in flight, and the output card belongs to
  // the chat the command ran against.
  const sid = targetSid ?? activeSession.get()
  if (!sid) return
  const s = sessionsById.get()[sid]
  if (!s) return
  patchSession(sid, { messages: [...s.messages, { id: nid(), role, text: t.slice(0, 32000), ts: Date.now(), ...(cmd ? { cmd } : {}) }] })
  schedulePersist(sid)
}

export function historyFor(sessionId: string) {
  return sessionsById.get()[sessionId]
}

export function applyHistory(
  sessionId: string,
  list?: Array<Record<string, unknown>>,
  inflight?: ServerInflightTurn | null,
) {
  const mapped: ChatMessage[] = []
  for (const m of list ?? []) {
    const role = String(m.role ?? '') === 'user' ? 'user' : 'assistant'
    const raw = (m.content ?? m.text ?? '') as unknown
    const text = textOf(raw).trim()
    if (text === '[object Object]') continue
    // Media-bearing history rows (@image:/@file: directives, markdown
    // images, the gateway's inline native-vision data URLs) surface as media
    // segments on both roles. The char cap is applied AFTER extraction so
    // base64 data URLs never slice mid-token.
    const extracted = extractMedia(text ? [{ kind: 'text' as const, text }] : [])
    const hasMedia = extracted.some((seg) => seg.kind === 'media')
    // BUG-083: the gateway forwards each assistant row's durable reasoning
    // on every resume — map it into the collapsible thinking block instead
    // of discarding it.
    const reasoning = role === 'assistant' ? textOf(m.reasoning ?? m.reasoning_content ?? '').trim() : ''
    if (!hasMedia && !text && !reasoning) continue
    const capped = extracted.map((seg) =>
      seg.kind === 'text' && seg.text.length > HISTORY_TEXT_MAX
        ? { ...seg, text: `${seg.text.slice(0, HISTORY_TEXT_MAX)}…` }
        : seg,
    )
    const rowTs = toMs(Number(m.ts ?? m.timestamp)) || Date.now()
    const segs: ChatSegment[] = []
    if (reasoning) {
      segs.push({
        kind: 'thinking',
        text: `${reasoning.slice(0, HISTORY_TEXT_MAX)}${reasoning.length > HISTORY_TEXT_MAX ? '…' : ''}`,
        startedAt: rowTs,
      })
    }
    if (hasMedia) {
      segs.push(...capped)
    } else if (reasoning) {
      segs.push({
        kind: 'text',
        text: `${text.slice(0, HISTORY_TEXT_MAX)}${text.length > HISTORY_TEXT_MAX ? '…' : ''}`,
      })
    }
    const rowText = hasMedia ? joinedTextOf(capped) : text
    mapped.push({
      id: nid(),
      role,
      text: `${rowText.slice(0, HISTORY_TEXT_MAX)}${rowText.length > HISTORY_TEXT_MAX ? '…' : ''}`,
      ts: rowTs,
      ...(segs.length ? { segments: segs } : {}),
    })
  }
  const prevEntry = sessionsById.get()[sessionId]
  const reconciled = reconcileHistoryMessages(mapped, prevEntry?.messages ?? [], {
    inflight,
    makeId: nid,
  }) as ChatMessage[]
  if (reconciled.length) {
    patchSession(sessionId, { messages: reconciled.slice(-MAX_MESSAGES) })
    schedulePersist(sessionId)
  }
}

// ── Sending ────────────────────────────────────────────────────────────────

// One in-flight submit per chat: a send to chat B while chat A's ack is still
// pending must not be queued behind (or delivered to) A.
const sendingSessions = new Set<string>()
// The first-send push arm runs at most once per app run (push.ts's own
// armed-key makes it once per install).
let pushArmed = false

// Hermes answers session-scoped RPCs with this when the live handle died
// server-side (serve restart / reinstall mints fresh live ids) or the stored
// session no longer exists (backend purge, re-pair to a different machine).
const SESSION_NOT_FOUND_RE = /session not found/i
export const isSessionNotFound = (err: unknown): boolean =>
  err instanceof Error && SESSION_NOT_FOUND_RE.test(err.message)

/** BUG-036 row copy for a submit whose ack timed out after the frame left —
 *  honest about the ambiguity, unlike a plain 'failed' marker. */
const UNCONFIRMED_SEND_TEXT =
  'Sent — no confirmation from the computer; it may have gone through. Retry only if it did not.'

// ── OpenCode mode (transport branch) ───────────────────────────────────────
//
// `thinkerAtom.get() === 'opencode'` swaps sendPrompt's submit leg for
// runOpencodeTurn: the SSE events are written through the SAME internal
// reducers the gateway event handlers use (queueStream / upsertToolIn /
// patchSession), so the transcript renders identically — only the wire
// differs. The canceller and the permission ask ride module maps keyed by the
// chat's LIVE id; the mapKey handed to opencodeChat is always the chat's
// PERSISTENT storedId (ocSessionFor's contract).

/** Live sid → canceller for the OpenCode turn in flight on that chat. */
const ocTurns = new Map<string, () => void>()

// ── per-chat thinker (OPENCODE-MODE: a chat's brain is fixed at creation) ───
// The Settings switch is for NEW chats. Existing chats keep the brain they
// were created under — a chat never silently swaps brains mid-history.
// Legacy chats (pre-OpenCode builds) were all hermes chats, so an absent
// stamp means 'moch'.
const CHAT_THINKER_KEY = 'hermes.chat.thinker.v1'
const chatThinkers = new Map<string, Thinker>()
let chatThinkersFlushPending = false
void (async () => {
  try {
    const raw = await AsyncStorage.getItem(CHAT_THINKER_KEY)
    if (raw) {
      for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, string>)) {
        if (v === 'moch' || v === 'opencode') chatThinkers.set(k, v)
      }
    }
  } catch {}
})()

function persistChatThinkers(): void {
  if (chatThinkersFlushPending) return
  chatThinkersFlushPending = true
  setTimeout(() => {
    chatThinkersFlushPending = false
    void AsyncStorage.setItem(CHAT_THINKER_KEY, JSON.stringify(Object.fromEntries(chatThinkers))).catch(() => {})
  }, 300)
}

/** The brain a chat answers with. `moch` for anything unstamped (legacy). */
export function thinkerForChat(storedId: string | null | undefined): Thinker {
  if (!storedId) return thinkerAtom.get()
  return chatThinkers.get(storedId) ?? 'moch'
}

/** Stamp a chat's brain once, at creation. Later calls are no-ops. */
export function stampChatThinker(storedId: string, thinker: Thinker): void {
  if (!storedId || chatThinkers.has(storedId)) return
  chatThinkers.set(storedId, thinker)
  persistChatThinkers()
}
/** Live sid → the OpenCode permission ask blocking that chat's turn. */
const ocPermissions = new Map<string, OcPermissionInfo>()
/** Live sid → the OpenCode Form.Service question prompt blocking that turn. */
const ocQuestions = new Map<string, OcFormInfo>()

/** Reactive mirror of the OpenCode permission ask — the chat screen renders
 *  its card from this; `ocActivePermission` stays the sync accessor. */
export const ocPermissionLive = atom<{ sid: string; req: OcPermissionInfo } | null>(null)
/** Reactive mirror of the OpenCode question prompt blocking the active chat. */
export const ocQuestionLive = atom<{ sid: string; form: OcFormInfo } | null>(null)

/** The OpenCode permission ask pending on a chat, if any. */
export function ocActivePermission(sid: string): OcPermissionInfo | null {
  return ocPermissions.get(sid) ?? null
}

/** The OpenCode question prompt pending on a chat, if any. */
export function ocActiveQuestion(sid: string): OcFormInfo | null {
  return ocQuestions.get(sid) ?? null
}

// The reactive mirrors follow the screen: prompts that arrived while
// another chat was on screen render when that chat is opened.
activeSession.subscribe((id) => {
  const req = id ? ocPermissions.get(id) : undefined
  ocPermissionLive.set(id && req ? { sid: id, req } : null)
  const form = id ? ocQuestions.get(id) : undefined
  ocQuestionLive.set(id && form ? { sid: id, form } : null)
})

/** Answer the OpenCode question form pending on a chat. */
export async function ocReplyQuestion(sid: string, answer: OcFormAnswer): Promise<void> {
  const form = ocQuestions.get(sid)
  if (!form) return
  ocQuestions.delete(sid)
  if (ocQuestionLive.get()?.sid === sid) ocQuestionLive.set(null)
  clearAttentionLive(sid)
  const stored = sessionsById.get()[sid]?.storedId ?? ''
  const ocId = (stored ? await ocSessionFor(stored) : null) || form.sessionID
  if (!ocId) return
  try {
    await ocFormReply(ocId, form.id, answer)
    noteOcInteractiveChanged()
  } catch (err) {
    log('warn', 'opencode', `question reply failed: ${err instanceof Error ? err.message : String(err)}`)
    ocQuestions.set(sid, form)
    if (activeSession.get() === sid) ocQuestionLive.set({ sid, form })
    throw err
  }
}

/** Cancel/dismiss the OpenCode question form pending on a chat. */
export async function ocCancelQuestion(sid: string): Promise<void> {
  const form = ocQuestions.get(sid)
  if (!form) return
  ocQuestions.delete(sid)
  if (ocQuestionLive.get()?.sid === sid) ocQuestionLive.set(null)
  clearAttentionLive(sid)
  const stored = sessionsById.get()[sid]?.storedId ?? ''
  const ocId = (stored ? await ocSessionFor(stored) : null) || form.sessionID
  if (!ocId) return
  try {
    await ocFormCancel(ocId, form.id)
    noteOcInteractiveChanged()
  } catch (err) {
    log('warn', 'opencode', `question cancel failed: ${err instanceof Error ? err.message : String(err)}`)
    ocQuestions.set(sid, form)
    if (activeSession.get() === sid) ocQuestionLive.set({ sid, form })
    throw err
  }
}

/** Refresh pending OpenCode question forms for a live chat (focus recovery). */
export async function syncOcQuestions(liveId: string): Promise<void> {
  const s = sessionsById.get()[liveId]
  const stored = s?.storedId ?? ''
  if (!s || !stored || isPseudoStoredId(stored)) return
  const ocId = await ocSessionFor(stored)
  if (!ocId) return
  const revision = ocInteractiveRevisionValue()
  try {
    const raw = await ocListForms(ocId)
    if (revision !== ocInteractiveRevisionValue()) return
    const forms = Array.isArray(raw)
      ? raw.map(parseOcForm).filter((f): f is OcFormInfo => f !== null)
      : []
    const cur = sessionsById.get()[liveId]
    if (!cur || cur.storedId !== stored) return
    if (forms.length) {
      const form = forms[0]
      ocQuestions.set(liveId, form)
      if (activeSession.get() === liveId) ocQuestionLive.set({ sid: liveId, form })
    } else if (ocQuestions.has(liveId)) {
      ocQuestions.delete(liveId)
      if (ocQuestionLive.get()?.sid === liveId) ocQuestionLive.set(null)
    }
  } catch {
    // Best-effort sync; SSE / next focus handles recovery.
  }
}

/** Answer the OpenCode permission ask pending on a chat. */
export async function ocReplyPermission(sid: string, reply: 'once' | 'always' | 'reject'): Promise<void> {
  const req = ocPermissions.get(sid)
  if (!req) return
  ocPermissions.delete(sid)
  if (ocPermissionLive.get()?.sid === sid) ocPermissionLive.set(null)
  const stored = sessionsById.get()[sid]?.storedId ?? ''
  const ocId = stored ? await ocSessionFor(stored) : null
  if (!ocId) return
  try {
    await ocPermissionReply(ocId, req.id, reply)
    noteOcInteractiveChanged()
  } catch (err) {
    log('warn', 'opencode', `permission reply failed: ${err instanceof Error ? err.message : String(err)}`)
    // Put the ask back: a failed reply must not strand the server-blocked
    // turn with no card to answer.
    ocPermissions.set(sid, req)
    if (activeSession.get() === sid) ocPermissionLive.set({ sid, req })
  }
}

/** Build the OcTurnHooks that write chat.ts's own atoms for one chat. */
function ocHooksFor(sid: string): OcTurnHooks {
  return {
    // Same body as the 'message.start' event case: flush, revive-to-top,
    // stale-tail finalize, append the streaming assistant row.
    start: () => {
      flushStreams()
      const startStored = sessionsById.get()[sid]?.storedId
      if (startStored) bumpSessionActivity(startStored)
      clearAttentionLive(sid)
      const cur = sessionsById.get()[sid]
      if (!cur) return
      const list = cur.messages
      const last = list[list.length - 1]
      if (last?.role === 'assistant' && last.streaming) {
        // BUG-060: a STALE streaming tail (its turn died without a terminal
        // event) would swallow this new row — finalize it first.
        const list2 = [...cur.messages]
        list2[list2.length - 1] = freezeThoughts({ ...last, streaming: false })
        patchSession(sid, { messages: list2 })
      }
      const cur2 = sessionsById.get()[sid]
      patchSession(sid, {
        messages: [...(cur2?.messages ?? []), { id: nid(), role: 'assistant', text: '', streaming: true, ts: Date.now() }],
      })
    },
    text: (delta) => queueStream(sid, 'text', delta),
    replaceAnswer: (answer) => {
      flushStreams()
      const cur = sessionsById.get()[sid]
      if (!cur) return
      const text = answer.text.slice(0, HISTORY_TEXT_MAX)
      const source = answer.segments?.length
        ? answer.segments
        : [
            ...(answer.thinking ? [{ kind: 'thinking' as const, text: answer.thinking }] : []),
            ...(answer.text ? [{ kind: 'text' as const, text: answer.text }] : []),
          ]
      const segments: ChatSegment[] = source.map((seg) =>
        seg.kind === 'thinking'
          ? { kind: 'thinking', text: seg.text.slice(0, HISTORY_TEXT_MAX), startedAt: answer.ts }
          : { kind: 'text', text: seg.text.slice(0, HISTORY_TEXT_MAX) },
      )
      const list = [...cur.messages]
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].role !== 'assistant' || !list[i].streaming) continue
        list[i] = { ...list[i], text, segments, streaming: true }
        patchSession(sid, { messages: list })
        return
      }
      list.push({ id: nid(), role: 'assistant', text, segments, streaming: true, ts: answer.ts })
      patchSession(sid, { messages: list })
    },
    thinking: (delta) => queueStream(sid, 'thinking', delta),
    tool: (id, name, phase, preview, durationS) =>
      upsertToolIn(sid, { id, name, preview, status: phase, durationS }),
    permission: (req) => {
      ocPermissions.set(sid, req)
      if (activeSession.get() === sid) ocPermissionLive.set({ sid, req })
    },
    permissionResolved: (requestId) => {
      const existing = ocPermissions.get(sid)
      if (!existing || (requestId && existing.id !== requestId)) return
      ocPermissions.delete(sid)
      if (ocPermissionLive.get()?.sid === sid) ocPermissionLive.set(null)
      clearAttentionLive(sid)
    },
    question: (form) => {
      ocQuestions.set(sid, form)
      if (activeSession.get() === sid) ocQuestionLive.set({ sid, form })
      const preview = form.fields[0]?.description || form.fields[0]?.title || form.title || 'Question'
      flagAttention(sid, 'input', { title: form.title || 'Question', body: preview })
    },
    questionResolved: (formId) => {
      const existing = ocQuestions.get(sid)
      if (!existing || (formId && existing.id !== formId)) return
      ocQuestions.delete(sid)
      if (ocQuestionLive.get()?.sid === sid) ocQuestionLive.set(null)
      clearAttentionLive(sid)
    },
    // Same body as the 'message.complete' event case, minus the server-text
    // supersede (the OC final text IS the streamed text).
    complete: (text, failed, error) => {
      flushStreams()
      const doneStored = sessionsById.get()[sid]?.storedId
      if (doneStored) bumpSessionActivity(doneStored)
      const cur = sessionsById.get()[sid]
      if (!cur) return
      const list = [...cur.messages]
      let finalJoined = ''
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].role !== 'assistant' || !list[i].streaming) continue
        const done: ChatMessage = {
          ...list[i],
          streaming: false,
          status: failed ? 'failed' : 'ok',
          error: failed ? (error ?? 'Turn failed') : undefined,
        }
        // Media extraction runs in place, exactly like message.complete.
        const base: ChatSegment[] = done.segments ?? (done.text ? [{ kind: 'text', text: done.text }] : [])
        const extracted = extractMedia(base)
        finalJoined = joinedTextOf(extracted).slice(0, HISTORY_TEXT_MAX)
        list[i] = freezeThoughts({ ...done, segments: extracted, text: finalJoined })
        break
      }
      // BUG-061 parity: the finalize loop only updates an EXISTING streaming
      // row — a missed start appends instead of discarding the answer.
      if (!finalJoined && text) {
        list.push({
          id: nid(),
          role: 'assistant',
          text: stripMediaFromText(text).slice(0, HISTORY_TEXT_MAX),
          ts: Date.now(),
          ...(failed ? { status: 'failed' as const, error: error ?? 'Turn failed' } : {}),
        })
      }
      if (list.length) patchSession(sid, { messages: list })
      patchSession(sid, {
        tools: cur.tools.map((t) =>
          t.status === 'running' ? { ...t, status: failed ? 'failed' as const : 'done' as const } : t,
        ),
        busy: false,
      })
      schedulePersist(sid)
      maybeFlushQueue(sid)
      const finalText = finalJoined || stripMediaFromText(text)
      flagAttention(
        sid,
        failed ? 'error' : 'done',
        {
          title: failed ? 'Turn failed' : 'Agent replied',
          body: failed ? (error ?? 'Turn failed') : finalText,
        },
      )
      // Mascot: error on a failed turn; success is promoted to a celebration
      // by the hook when its own busy-start says the turn ran ≥30s.
      mochiMoment.set({ kind: failed ? 'error' : 'success', sid, at: Date.now() })
    },
  }
}

/** The OpenCode submit leg of sendPrompt: prompt + SSE pump, cancellable. */
async function runOcSubmit(sid: string, text: string, title: string | undefined): Promise<void> {
  const stored = sessionsById.get()[sid]?.storedId ?? ''
  const cancel = { current: false }
  ocTurns.set(sid, () => { cancel.current = true })
  try {
    await runOpencodeTurn({
      mapKey: stored || sid,
      // The placeholder 'New chat' would name the OC session forever — the
      // first message titles it instead.
      title: title && title !== 'New chat' ? title : text,
      text,
      // Issue 16: a leading /name that is an OFFICIAL OpenCode command
      // (registry loaded from the server) submits via the session command
      // endpoint after the session is ensured — same SSE pump, so output
      // renders like any OC turn. Unknown/empty registry → plain prompt.
      command: ocCommandTurnPayload(text) ?? undefined,
      hooks: ocHooksFor(sid),
      isCancelled: () => cancel.current,
    })
  } finally {
    ocTurns.delete(sid)
    // The ask belongs to the turn — a turn that ended (any way) leaves no
    // card behind.
    if (ocPermissions.delete(sid) && ocPermissionLive.get()?.sid === sid) ocPermissionLive.set(null)
    if (ocQuestions.delete(sid) && ocQuestionLive.get()?.sid === sid) ocQuestionLive.set(null)
    // The turn may have created or renamed the OC session — the drawer's
    // 15s cache is now stale by definition.
    invalidateOcSessionsCache()
  }
}

// ── OpenCode history hydration (shared with the drawer's openOcChat) ───────

/** Stored ids whose OpenCode history landed this run. Only SUCCESSFUL loads
 *  are marked, so a failed fetch (server still booting) retries later. */
const ocHydrated = new Set<string>()

/** Map OpenCode history rows into this app's ChatMessage/ToolItem shapes. */
function ocRowsToMessages(rows: OcHistoryRow[]): {
  messages: ChatMessage[]
  tools: ToolItem[]
  attachmentNames: Map<string, string[]>
} {
  const msgs: ChatMessage[] = []
  const tools: ToolItem[] = []
  const attachmentNames = new Map<string, string[]>()
  for (const r of rows) {
    if (r.role === 'user') {
      const id = nid()
      msgs.push({
        id,
        role: 'user',
        text: (r.text === '[attachment]' ? '' : r.text).slice(0, HISTORY_TEXT_MAX),
        ts: r.ts,
      })
      if (r.attachmentNames?.length) attachmentNames.set(id, r.attachmentNames)
      continue
    }
    // Grouped rows carry the turn's blocks in stream order (thinking/text
    // interleaved across steps); fall back to thinking-then-text for older
    // rows. `text` stays the joined text blocks in both paths.
    let segments: ChatSegment[]
    if (r.segments?.length) {
      segments = r.segments.map((seg) =>
        seg.kind === 'thinking'
          ? { kind: 'thinking' as const, text: seg.text.slice(0, HISTORY_TEXT_MAX), startedAt: r.ts }
          : { kind: 'text' as const, text: seg.text.slice(0, HISTORY_TEXT_MAX) },
      )
    } else {
      segments = []
      if (r.thinking) segments.push({ kind: 'thinking', text: r.thinking.slice(0, HISTORY_TEXT_MAX), startedAt: r.ts })
      if (r.text) segments.push({ kind: 'text', text: r.text.slice(0, HISTORY_TEXT_MAX) })
    }
    const text = segments.filter((x) => x.kind === 'text').map((x) => x.text).join('\n')
    msgs.push({
      id: nid(),
      role: 'assistant',
      text: text.slice(0, HISTORY_TEXT_MAX),
      ts: r.ts,
      ...(segments.length ? { segments } : {}),
    })
    for (const t of r.tools ?? []) {
      tools.push({ id: `${r.ts}_${t.id}`, name: t.name, status: t.ok ? 'done' : 'failed' })
    }
  }
  return { messages: msgs, tools, attachmentNames }
}

/** Cold/server-only history has filenames but no local tile paths; keep the
 *  names visible in the user bubble. Locally reconciled rows keep their real
 *  media segments and never take this fallback. */
function appendOcAttachmentNames(
  messages: ChatMessage[],
  attachmentNames: Map<string, string[]>,
): ChatMessage[] {
  return messages.map((m) => {
    const names = attachmentNames.get(m.id)
    if (!names?.length || m.segments?.some((s) => s.kind === 'media')) return m
    const text = [m.text === '[attachment]' ? '' : m.text, ...names]
      .filter(Boolean)
      .join('\n')
      .slice(0, HISTORY_TEXT_MAX)
    return { ...m, text, ...(text ? { segments: [{ kind: 'text' as const, text }] } : {}) }
  })
}

/** Last index matching `pred`, or -1 (findLastIndex is ES2023; the app's
 *  tsconfig libs stop at ES2022). */
function lastIndexWhere<T>(list: T[], pred: (x: T) => boolean): number {
  for (let i = list.length - 1; i >= 0; i--) if (pred(list[i])) return i
  return -1
}

/** Live ids with a hydration fetch in flight (focus + deps can both fire). */
const ocHydrating = new Set<string>()

/** Last FORCED fetch per stored id (ms). Focus churn must not hammer the
 *  server; the transcript is only stale until the next focus/dep change. */
const ocHydrateAt = new Map<string, number>()
const OC_HYDRATE_THROTTLE_MS = 1500

/**
 * Hydrate an OpenCode-backed chat from the OC server.
 *
 * Cold path (empty transcript): pull once per stored chat.
 *
 * Forced path (`force`, used on focus and session switch): re-pull even when
 * the transcript is non-empty — a turn that completed while the user was on
 * another tab exists only in the server history. A non-empty transcript is
 * MERGED, not replaced: keep it up to the last local user row and append the
 * mapped rows after that same user row (replacing a partial assistant row
 * with the complete grouped turn, while keeping local-only rows before it).
 * If that user text is not in the history (not persisted / failed send), the
 * local transcript is left untouched. Never touches a busy chat.
 */
export async function hydrateOcHistory(liveId: string, opts?: { force?: boolean }): Promise<void> {
  const force = opts?.force === true
  const s = sessionsById.get()[liveId]
  const stored = s?.storedId ?? ''
  if (!s || !stored || isPseudoStoredId(stored)) return
  if (!force && (s.messages.length || ocHydrated.has(stored))) return
  if (ocHydrating.has(liveId)) return
  if (force) {
    const at = ocHydrateAt.get(stored) ?? 0
    if (Date.now() - at < OC_HYDRATE_THROTTLE_MS) return
    ocHydrateAt.set(stored, Date.now())
  }
  ocHydrating.add(liveId)
  try {
    const rows = await loadOcHistory(stored)
    if (!rows) return // error or no mapping yet — leave unmarked so it retries
    // Re-read after the await: a turn may have started (or the chat re-keyed
    // from pending:<stored> onto a live session id) meanwhile — follow the
    // storedId across key rotation so history still lands, never fight busy state.
    const targetId = sessionsById.get()[liveId] ? liveId : entryKeyFor(stored)
    const cur = targetId ? sessionsById.get()[targetId] : undefined
    if (!targetId || !cur || cur.storedId !== stored || cur.busy) {
      if (force) ocHydrateAt.delete(stored)
      return
    }
    ocHydrated.add(stored)
    if (!rows.length) return
    const { messages: mapped, tools: mappedTools, attachmentNames } = ocRowsToMessages(rows)
    const displayMapped = appendOcAttachmentNames(mapped, attachmentNames)
    if (!cur.messages.length) {
      // Cold path: nothing local to protect.
      patchSession(targetId, {
        messages: [...cur.messages, ...displayMapped].slice(-MAX_MESSAGES),
        tools: [...cur.tools, ...mappedTools].slice(-MAX_TOOLS),
      })
      schedulePersist(targetId)
      return
    }
    if (!force) return // messages appeared mid-fetch — cold path stays put
    // Forced merge: reconcile server history against local messages so user
    // prompts, unpersisted/failed local user sends, command cards, and live
    // tails survive, while broken assistant-only caches heal from the server.
    const reconciled = appendOcAttachmentNames(
      reconcileHistoryMessages(mapped, cur.messages, { makeId: nid, preserveLocalFailures: true }) as ChatMessage[],
      attachmentNames,
    )
    const mappedUserIdx = lastIndexWhere(mapped, (m) => m.role === 'user' && m.text.trim().length > 0)
    const tailToolIds = new Set<string>()
    for (const row of mappedUserIdx >= 0 ? rows.slice(mappedUserIdx + 1) : rows) {
      for (const t of row.tools ?? []) tailToolIds.add(t.id)
    }
    const keptTools = cur.tools.filter((t) => !tailToolIds.has(t.id))
    const seen = new Set(keptTools.map((t) => t.id))
    const added = mappedTools.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)))
    patchSession(targetId, {
      messages: reconciled.slice(-MAX_MESSAGES),
      tools: [...keptTools, ...added].slice(-MAX_TOOLS),
    })
    schedulePersist(targetId)
  } finally {
    ocHydrating.delete(liveId)
  }
}

/**
 * Open a chat backed by an existing OpenCode session (drawer row tap). The
 * local identity is a fresh hermes chat window — the persistent handle the
 * ocSessionFor map keys off — and its transcript hydrates from the OpenCode
 * server. Mirrors the drawer's recent-chat open: the screen is already on
 * the target when this resolves.
 */
export async function openOcChat(ocId: string, title?: string): Promise<void> {
  // Reuse the local session already bound to `ocId` so returning to an active
  // or previously opened OpenCode conversation keeps its in-flight user
  // messages, busy stream state, and cached transcript intact.
  const knownStored = Object.values(sessionsById.get()).map((s) => s.storedId).filter(Boolean)
  const existingStored = await findStoredIdForOcSession(ocId, knownStored)
  if (existingStored) {
    unusedDraftStoredIds.delete(existingStored)
    if (chatThinkers.get(existingStored) !== 'opencode') {
      chatThinkers.set(existingStored, 'opencode')
      persistChatThinkers()
    }
    const live = liveIdFor(existingStored)
    const hit = live ? sessionsById.get()[live] : undefined
    if (hit && !hit.detached) {
      if (title && (!hit.title || hit.title === 'New chat')) patchSession(live!, { title })
      activeSession.set(live!)
      clearAttention(existingStored)
      void AsyncStorage.setItem(LAST_SESSION_KEY, existingStored)
      if (!hit.busy) void hydrateOcHistory(live!, { force: true }).catch(() => {})
      return
    }
    // Cold or detached OpenCode chat: open its placeholder + cached transcript
    // immediately and hydrate directly from OpenCode HTTP. Its Hermes spine
    // may have been lazy (no state.db row), so a "session not found" from
    // Hermes recovers the spine cleanly without ever falling back to newChat().
    chatBanner.set(null)
    void setActiveBot(null)
    const key = hit ? live! : seedPlaceholder(existingStored, title)
    if (hit && title && (!hit.title || hit.title === 'New chat')) patchSession(key, { title })
    activeSession.set(key)
    clearAttention(existingStored)
    const hasLocal = !!(sessionsById.get()[key]?.messages.length)
    setSessionLoading(existingStored, !hasLocal)
    void AsyncStorage.setItem(LAST_SESSION_KEY, existingStored)
    void loadCachedTranscript(existingStored)
    const ocHydrate = sessionsById.get()[key]?.busy
      ? Promise.resolve()
      : hydrateOcHistory(key, { force: true }).catch(() => {})
    try {
      const r = await resumeShared(existingStored)
      if (activeStoredId.get() === r.storedId) activeSession.set(r.sessionId)
      void AsyncStorage.setItem(LAST_SESSION_KEY, r.storedId)
      if (!sessionsById.get()[r.sessionId]?.busy) {
        await hydrateOcHistory(r.sessionId, { force: !!(sessionsById.get()[r.sessionId]?.messages.length) }).catch(() => {})
      }
    } catch (err) {
      if (isSessionNotFound(err)) {
        try {
          const recovered = await recoverOcSpine(existingStored, ocId, title)
          if (!sessionsById.get()[recovered]?.busy) {
            await hydrateOcHistory(recovered, { force: !!(sessionsById.get()[recovered]?.messages.length) }).catch(() => {})
          }
        } catch {
          // Hermes offline: the OpenCode placeholder + HTTP history stay open.
        }
      }
    } finally {
      await ocHydrate
      setSessionLoading(existingStored, false)
    }
    return
  }

  const cur = activeSession.get()
  const curState = cur ? sessionsById.get()[cur] : undefined
  let sid: string
  if (
    curState &&
    !curState.provisional &&
    !curState.busy &&
    curState.messages.length === 0 &&
    thinkerForChat(curState.storedId) === 'opencode'
  ) {
    // An empty current OpenCode window is reused — opening a chat from the
    // drawer shouldn't stack a throwaway 'New chat' underneath.
    sid = cur!
  } else {
    sid = await newChat()
  }
  if (title) patchSession(sid, { title })
  if (sessionsById.get()[sid]?.provisional) sid = await ensureSession()
  if (title) patchSession(sid, { title })
  const stored = sessionsById.get()[sid]?.storedId ?? ''
  if (!stored) return
  unusedDraftStoredIds.delete(stored)
  if (chatThinkers.get(stored) !== 'opencode') {
    chatThinkers.set(stored, 'opencode')
    persistChatThinkers()
  }
  await ocRememberSession(stored, ocId)
  ocHydrated.delete(stored)
  setSessionLoading(stored, true)
  try {
    await hydrateOcHistory(sid)
  } finally {
    setSessionLoading(stored, false)
  }
}

export async function sendPrompt(
  rawText: string,
  opts?: {
    session?: string
    attachments?: PendingAttachment[]
    /** Chip progress sink (composer); absent on queue-flush sends. */
    onAttachment?: (id: string, patch: Partial<PendingAttachment>) => void
  },
) {
  const raw = rawText.trim()
  const attachments = opts?.attachments ?? []
  // Text-optional: attachment-only sends (ChatGPT captionless photos) are the
  // point — early-return only when there is genuinely nothing to send.
  if (!raw && !attachments.length) return
  // The user's own 8000-char slice runs BEFORE ref_text is appended (the
  // refs are budgeted on top, never truncated) — see appendRefText.
  const text = raw.slice(0, 8000)
  flushStreams()
  // A pinned send targets one specific session (the busy-queue flush uses
  // this when its chat's turn ends while the user is elsewhere). Unpinned
  // sends keep the old contract: whatever chat is active.
  const pinned = opts?.session
  // A pinned send to a session that vanished (deleted mid-flight) must fail,
  // never fall through to the active chat.
  if (pinned && !sessionsById.get()[pinned]) {
    throw new Error(`sendPrompt: pinned session ${pinned} is not tracked`)
  }
  const lockKey = pinned ?? activeSession.get() ?? '_boot'
  if (sendingSessions.has(lockKey)) {
    // BUG-003: the composer is already cleared and no bubble exists — the
    // old silent outbox park made the text invisible (the outbox only
    // flushes on an offline→online edge) and a later flush would deliver
    // it to whichever chat is active. Park it on the chat's VISIBLE
    // busy-queue instead: the strip shows it immediately and
    // maybeFlushQueue delivers it when this chat's turn ends.
    const lockedStored = sessionsById.get()[lockKey]?.storedId
    if (lockedStored) {
      const queuedItem = enqueueSend(lockedStored, text, { allowEmpty: attachments.length > 0 })
      if (queuedItem) {
        if (attachments.length) setQueuedAttachments(queuedItem.id, attachments)
        return
      }
      // Queue full — fall through to the outbox so the text still survives.
    }
    // BH-000019: record the chat the text was COMPOSED in (the lock key is
    // the pinned session or the active one) so a later flush routes through
    // it while that window/session is still tracked.
    enqueueOffline(text, lockedStored ?? '', lockKey === '_boot' ? undefined : lockKey)
    return
  }
  sendingSessions.add(lockKey)
  // First message of a fresh install is the one honest moment to offer push
  // ("buzz me when the reply lands") — one ask per install, fire-and-forget,
  // and never on a cold app open. Lazy require: chat.ts must stay loadable in
  // plain node (suites) and push.ts drags expo modules.
  if (!pushArmed) {
    pushArmed = true
    try { void require('./push').armPushOnFirstSend() } catch {}
  }

  let sid = ''
  let rowId = ''
  // BUG-036: flips when a prompt.submit frame was SENT and then timed out —
  // the turn may be running remotely. The row becomes 'unconfirmed' instead
  // of 'failed', and nothing downstream retries it automatically.
  let submitUnconfirmed = false
  try {
    await pendingDraftRehome
    try {
      const ps = pinned ? sessionsById.get()[pinned] : undefined
      if (ps?.provisional) {
        // The optimistic new-chat window — wait for ITS create (the entry is
        // active by construction), never a second one.
        sid = await ensureSession()
      } else if (ps && !ps.detached) {
        sid = pinned!
      } else if (ps?.storedId) {
        // The handle was released (idle evict) — bring it back quietly (this
        // may be a background flush; the shared core's re-point is guarded,
        // so it can't steal the screen), then send.
        sid = await resumeOrRecoverOc(ps.storedId)
      } else {
        sid = await ensureSession()
      }
    } catch (err) {
      // Offline — keep the message visible as failed with retry. Patch the
      // session we tried to reach (the active one unless this was pinned).
      // The row keeps its media segments (rendered from localUri) so the
      // user sees what failed; the attachments themselves are not retried
      // (known silent-loss path: nothing was uploaded yet, the outbox stays
      // text-only — see the design's finding 9).
      const target = pinned ?? activeSession.get()
      const t0 = target ? sessionsById.get()[target] : undefined
      if (t0) {
        patchSession(target!, {
          messages: [
            ...t0.messages,
            {
              id: nid(),
              role: 'user',
              text,
              ts: Date.now(),
              status: 'failed',
              error: err instanceof Error ? err.message : 'Not connected',
              ...(attachments.length ? { segments: userSegmentsFor(text, attachments) } : {}),
            },
          ],
        })
        mochiMoment.set({ kind: 'error', sid: target!, at: Date.now() })
      }
      // BUG-008: re-enqueue pinned to the chat the send was bound for, so a
      // later flush delivers it HERE and not to whichever chat is active.
      // BH-000019: `target` (the provisional window's temp id included) is
      // the origin — the pseudo stored id is unpinnable, but the window is
      // still tracked and a flush can route through its own keyed create.
      enqueueOffline(text, t0?.storedId ?? '', target ?? undefined)
      throw err
    }

    // Patch THIS session: a fast chat switch mid-send must not graft the user
    // bubble onto whichever conversation is active by the time this runs.
    rowId = nid()
    const s = sessionsById.get()[sid]
    if (s?.storedId) unusedDraftStoredIds.delete(s.storedId)
    if (s) {
      patchSession(sid, {
        messages: [
          ...s.messages,
          {
            id: rowId,
            role: 'user',
            text,
            ts: Date.now(),
            ...(attachments.length ? { segments: userSegmentsFor(text, attachments) } : {}),
          },
        ],
        tools: [],
        busy: true,
      })
    }
    // The single funnel for the mascot's task-received / thank-you / shy
    // reactions: direct sends and queued heads (maybeFlushQueue) both pass.
    mochiSent.set({ text, sid, at: Date.now() })
    // The user is here and acting — drop any stale badge on this chat.
    clearAttentionLive(sid)
    schedulePersist(sid)

    // ── Attach step (mirrors desktop withSessionNotFoundResume): upload +
    // image.attach/file.attach AFTER the live sid resolves, immediately
    // before prompt.submit. processAttachments detaches on its own internal
    // failures; a prompt.submit failure below detaches explicitly so the
    // session never carries orphaned images into the next turn.
    let submitText = text
    let attachedImagePaths: string[] = []
    if (attachments.length) {
      const outcome = await processAttachments({
        sessionId: sid,
        attachments,
        onAttachment: opts?.onAttachment,
      })
      attachedImagePaths = outcome.attachedImagePaths
      submitText = appendRefText(text, outcome.refTexts)
      patchRowMediaPaths(sid, rowId, attachments, outcome.pathsById)
    }
    // One submit leg, twice at most: the session-not-found retry below is a
    // deliberate single re-fire (that error is a definitive NOT-delivered
    // answer, so resubmitting cannot duplicate the text). Both legs flag a
    // timeout as unconfirmed.
    // BUG-036 (client half): both legs share ONE client_request_id minted for
    // this logical submit. The server (once its half ships) uses it to dedupe
    // a frame that was delivered but whose ack was lost. The session-not-found
    // leg deliberately reuses the id (that error means nothing was started, so
    // replay is safe); a 4009 truncation/busy refusal is a deliberate NEW
    // submit and must mint a fresh id — no such leg reuses this call site
    // today. The pending map's client-local `r<n>` ids change per retry leg
    // and are useless as dedupe keys, hence the explicit id.
    const clientRequestId = mintRequestId()
    const submitRpc = () =>
      rpc('prompt.submit', { session_id: sid, text: submitText, client_request_id: clientRequestId }).catch((err: unknown) => {
        if (isGatewayTimeout(err)) submitUnconfirmed = true
        throw err
      })
    if (thinkerForChat(s?.storedId ?? null) === 'opencode') {
      // OpenCode mode: the turn streams over SSE. Setup failures propagate
      // into sendPrompt's catch below — the user row fails honestly with the
      // message.
      try {
        await runOcSubmit(sid, submitText, s?.title)
      } catch (err) {
        // OcError(0): the POST frame was already on the wire when the local
        // deadline or the connection gave up — the turn may be running. Same
        // BUG-036 treatment as a gateway timeout: the row goes 'unconfirmed'
        // and rpcRetry refuses to auto-resubmit a maybe-delivered prompt.
        if (err instanceof OcError && err.status === 0) submitUnconfirmed = true
        throw err
      }
    } else {
      try {
        try {
          await submitRpc()
        } catch (err) {
          if (!isSessionNotFound(err)) throw err
          // The live handle died server-side (serve restart / reinstall) while
          // the chat looked perfectly open. Re-resume by the stored id — that
          // mints a fresh live id, and runResume's merge carries the user row
          // we already appended onto the new entry — then retry once. Desktop
          // parity: withSessionNotFoundResume.
          const stored = sessionsById.get()[sid]?.storedId
          if (!stored) throw err
          log('warn', 'chat', `session not found (${sid}) — re-resuming ${stored} and retrying the send`)
          const fresh = await resumeShared(stored)
          sid = fresh.sessionId
          await submitRpc()
        }
      } catch (err) {
        // Detach only when the submit definitively did NOT land — a delivered
        // (unconfirmed) turn is still using those images server-side.
        if (attachedImagePaths.length && !submitUnconfirmed) void detachImages(sid, attachedImagePaths)
        throw err
      }
    }
    // Revive-to-top: the send just made this chat the most recently active
    // one — bump its local timestamp and move its list row to the front so
    // the drawer/Chats reorders NOW (the ≤60s poll would otherwise be the
    // first reorder, and the row's started_at is creation time only).
    const sentStored = sessionsById.get()[sid]?.storedId
    if (sentStored) bumpSessionActivity(sentStored)
  } catch (err) {
    if (sid) {
      const s2 = sessionsById.get()[sid]
      if (s2) patchSession(sid, { busy: false })
      const list = [...(s2?.messages ?? [])]
      const idx = rowId
        ? list.findIndex((m) => m.id === rowId)
        : [...list].reverse().findIndex((m) => m.role === 'user' && m.text === text)
      if (idx >= 0) {
        const real = rowId ? idx : list.length - 1 - idx
        // BUG-036: a submit-phase timeout is UNCONFIRMED, not failed — the
        // frame was already on the wire (the channel sends before it waits
        // and has no cancellation), so the turn may be running remotely.
        // Distinct copy + status; the retry affordance stays (rendered like
        // a failed row), but nothing retries automatically.
        // OcError: render the classifier's status + human class (403/quota,
        // 404, 5xx) — a status-0 OcError keeps 'unconfirmed' as its status
        // and its message names the real cause WHILE keeping the
        // "may have gone through" guidance (the row is ambiguous, not dead).
        list[real] = {
          ...list[real],
          status: submitUnconfirmed ? 'unconfirmed' : 'failed',
          error: err instanceof OcError
            ? submitUnconfirmed
              ? `${UNCONFIRMED_SEND_TEXT} (${describeOcError(err)})`
              : describeOcError(err)
            : submitUnconfirmed
              ? UNCONFIRMED_SEND_TEXT
              : err instanceof Error ? err.message : 'Send failed',
        }
        patchSession(sid, { messages: list })
      }
    } else {
      patchActive({ busy: false })
    }
    // Automated callers (queue/outbox flush) match on this wrapper so they
    // never blind-retry a maybe-delivered submit; manual callers just see
    // the message.
    throw submitUnconfirmed && isGatewayTimeout(err)
      ? new UnconfirmedSubmitError(err)
      : err
  } finally {
    sendingSessions.delete(lockKey)
  }
}

export async function retryMessage(id: string) {
  const sid = activeSession.get()
  if (!sid) return
  const m = sessionsById.get()[sid]?.messages.find((x) => x.id === id)
  if (!m || m.role !== 'user') return
  // Media rows are not retryable (design finding 9): the attachments can't be
  // re-picked from here, so a text-only retry would silently drop them.
  if (m.segments?.some((seg) => seg.kind === 'media')) return
  // BUG-036: retrying an UNCONFIRMED row stays manual but is warned — the
  // earlier attempt may have been delivered, so this resend can duplicate
  // it. Same warn vocabulary as the attention toasts (amber 'input').
  if (m.status === 'unconfirmed') {
    const st = sessionsById.get()[sid]?.storedId
    pushToast({
      kind: 'input',
      title: 'Retrying an unconfirmed message',
      body: 'The earlier attempt may have gone through — this can send it twice.',
      storedId: st && !isPseudoStoredId(st) ? st : '',
      chatTitle: sessionsById.get()[sid]?.title,
    })
  }
  patchSession(sid, { messages: messages.get().filter((x) => x.id !== id) })
  // BUG-008: drop this chat's outbox copy of the same text first — the old
  // code resent while the outbox entry survived, so the reconnect flush
  // delivered the message a second time. If the retry fails, sendPrompt's
  // offline path re-enqueues it, so exactly one copy always remains.
  const retryStored = sessionsById.get()[sid]?.storedId ?? ''
  outbox.set(outbox.get().filter((x) => !(x.text === m.text && (x.storedId === retryStored || x.storedId === ''))))
  void persistOutbox()
  // Pinned to THIS chat: a retry must never land in whichever chat is
  // active by the time the RPC resolves.
  await sendPrompt(m.text, { session: sid })
}

export async function stopRun() {
  const sid = activeSession.get()
  if (!sid) return
  if (thinkerForChat(sessionsById.get()[sid]?.storedId) === 'opencode') {
    // OpenCode mode: cancel the local SSE pump AND tell the server to stop
    // the turn. The hermes session.interrupt RPC does not apply to an
    // OpenCode chat. busy + the queued follow-up are owned by the cancelled
    // runner's complete hook — patching them HERE races the next queued
    // turn (its sendPrompt sets busy:true, then the cancelled runner's
    // complete flips it false under a live prompt and unlocks the composer).
    ocTurns.get(sid)?.()
    if (ocQuestions.has(sid)) void ocCancelQuestion(sid).catch(() => {})
    const stored = sessionsById.get()[sid]?.storedId
    if (stored) {
      void ocSessionFor(stored)
        .then((ocId) => (ocId ? ocInterrupt(ocId) : undefined))
        .catch(() => {})
    }
    flushStreams()
    mochiMoment.set({ kind: 'apologetic', sid, at: Date.now() })
    return
  }
  let stopped = false
  try {
    await rpc('session.interrupt', { session_id: sid })
    stopped = true
  } catch (err) {
    log('warn', 'chat', `interrupt failed: ${String(err)}`)
  }
  flushStreams()
  // BUG-047: only declare idle when the interrupt actually landed — the old
  // code cleared busy unconditionally, so a failed interrupt showed idle
  // while the server kept generating and the queue head flushed into a
  // still-running turn. Turn-end events reconcile the UI either way.
  if (stopped) patchSession(sid, { busy: false })
  mochiMoment.set({ kind: 'apologetic', sid, at: Date.now() })
  if (stopped) {
    // A stop is a turn-end edge too — queued follow-ups get their turn.
    maybeFlushQueue(sid)
  }
}

export async function steerRun(text: string) {
  const sid = activeSession.get()
  const t = text.trim().slice(0, 4000)
  if (!sid || !t) return
  if (thinkerForChat(sessionsById.get()[sid]?.storedId) === 'opencode') return
  const userRow = { id: nid(), role: 'user' as const, text: t, ts: Date.now() }
  // BUG-015: the user row belongs to `sid` — read THAT session's messages
  // from the map at patch time, never the computed ACTIVE view. The old
  // `messages.get()` resolved to whichever chat was active after the RPC:
  // switching mid-steer grafted — or wholesale replaced — the WRONG chat's
  // transcript while the steer bubble appeared nowhere.
  const targetMessages = () => sessionsById.get()[sid]?.messages ?? []
  // Prefer a true interrupt: `session.redirect` cancels the in-flight model
  // request (completed work + partial reasoning stay as context), appends the
  // text as a real user message, and the agent loop retries NOW — so a steer
  // sent during a no-tool reply lands immediately instead of riding the next
  // turn. While tools execute the server degrades it to a boundary steer on
  // its own, and a turn still building comes back 'queued' (next turn).
  try {
    const r = await rpc<{ status?: string }>('session.redirect', { session_id: sid, text: t })
    if (r?.status === 'redirected' || r?.status === 'queued') {
      patchSession(sid, { messages: [...targetMessages(), userRow] })
      return
    }
  } catch {
    /* unsupported agent or an idle race — plain steer still applies it */
  }
  // Fallback: buffer for the next tool-batch boundary. Works WHILE busy —
  // separate path from sendPrompt.
  await rpc('session.steer', { session_id: sid, text: t })
  patchSession(sid, { messages: [...targetMessages(), userRow] })
}

// ── Busy-queue flush ───────────────────────────────────────────────────────
//
// Messages sent while a turn was running sit in the per-chat queue (see
// sendQueue.ts). Every "session went idle" edge below hands the queue head to
// sendPrompt; the turn it starts keeps the session busy, and that turn's own
// end edge releases the next one — one queued message per turn, in order.

const queueFlushes = new Set<string>()

function maybeFlushQueue(liveId: string): void {
  const s = sessionsById.get()[liveId]
  if (!s?.storedId || s.busy || s.detached) return
  if (pendingBySession.get()[liveId]?.length) return // a question still blocks it
  if (!isConnected.get() && thinkerForChat(s.storedId) !== 'opencode') return // the reconnect edge retries
  if (sendingSessions.has(liveId)) return // a manual send is mid-ack
  if (queueFlushes.has(liveId)) return
  const head = peekQueued(s.storedId)
  if (!head) return
  queueFlushes.add(liveId)
  void (async () => {
    try {
      // Attachments composed with the head ride the in-memory map; nothing
      // was uploaded yet, so the attach step runs inside this sendPrompt.
      await sendPrompt(head.text, { session: liveId, attachments: queuedAttachments.get(head.id) })
      removeQueued(s.storedId, head.id)
      queuedAttachments.delete(head.id)
      // No recursion here: the submit only ACKed — busy is already true, and
      // the new turn's end edge (or its failure) drives the next release.
    } catch (err) {
      if (!shouldAutoRetry('submit', err)) {
        // BUG-036: the head's submit timed out AFTER its frame was sent —
        // it may be running on the machine right now. The delivered turn's
        // own end events re-release this queue, and leaving the head here
        // would resubmit the SAME text with zero user action. Drop it; the
        // visible 'unconfirmed' row carries the manual retry affordance.
        removeQueued(s.storedId, head.id)
        queuedAttachments.delete(head.id)
        log('warn', 'chat', `queued head submit unconfirmed for ${liveId} — removed from the queue (row marked unconfirmed)`)
      } else {
        // BUG-073: a session deleted mid-flush throws "not tracked" here —
        // say so instead of a silent empty catch (acceptable for a deleted
        // chat, but it should be visible in the log).
        log('warn', 'chat', `queued head flush failed for ${liveId}: ${String(err)}`)
      }
    } finally {
      queueFlushes.delete(liveId)
    }
  })()
}

// ── Server request answers (v7) ────────────────────────────────────────────
//
// The backend asks us questions over the same socket. Answering is a JSON-RPC
// RESPONSE frame carrying the request's `srq-…` id — there is no
// `*.respond` RPC method. (`clarify.respond`, `sudo.respond` and
// `secret.respond` do not exist and answer -32601.)

function withPending(sessionId: string, fn: (list: PendingRequest[]) => PendingRequest[]) {
  const map = { ...pendingBySession.get() }
  map[sessionId] = fn(map[sessionId] ?? [])
  pendingBySession.set(map)
  refreshBadge()
}

function answer(id: string, result: Record<string, unknown>) {
  getClient()?.respondServerRequest(id, result)
}

/** Retire an answered/cancelled question from the queue for its session. */
function retire(req: PendingRequest) {
  withPending(req.sessionId, (list) => list.filter((r) => r.id !== req.id))
  refreshBadge()
  // The last question resolved → the turn resumes (or ends); the yellow
  // "waiting on you" marker has done its job. While questions remain queued
  // the session is still blocked, so keep it.
  if (!(pendingBySession.get()[req.sessionId]?.length)) {
    clearAttentionLive(req.sessionId)
    // The answer may have been what let the turn finish — release the queue.
    maybeFlushQueue(req.sessionId)
  }
}

export async function respondApproval(choice: 'once' | 'session' | 'always' | 'deny', all = false, reqIn?: PendingRequest) {
  // BUG-086: an explicit request wins — the aggregate foreign card answers a
  // question that is not (and can never be) the active session's.
  const req = reqIn ?? pendingRequest.get()
  if (!req || req.method !== 'approval') return
  // v7 answer shape: { choice, all? }
  answer(req.id, { choice, all: all || undefined })
  retire(req)
  log('info', 'chat', `approval answered: ${choice}`)
}

export async function respondClarify(answerText: string, reqIn?: PendingRequest) {
  const t = answerText.trim().slice(0, 4000)
  if (!t) return
  const req = reqIn ?? pendingRequest.get()
  if (!req || req.method !== 'clarify') return
  // v7 answer shape: { answer } — or { answers } for a batch.
  answer(req.id, { answer: t })
  retire(req)
  log('info', 'chat', `clarify answered: ${req.id}`)
}

/** Answer a batch clarify with one answer per question id. */
export async function respondClarifyBatch(answers: Record<string, string>, reqIn?: PendingRequest) {
  const req = reqIn ?? pendingRequest.get()
  if (!req || req.method !== 'clarify') return
  answer(req.id, { answers })
  retire(req)
  log('info', 'chat', `clarify batch answered: ${req.id}`)
}

export async function respondPrivileged(allow: boolean, value?: string, reqIn?: PendingRequest) {
  const req = reqIn ?? pendingRequest.get()
  if (!req || (req.method !== 'sudo' && req.method !== 'secret')) return
  // v7 answer shape: { value }. A deny is an empty value — the backend treats
  // a blank secret as "not provided".
  answer(req.id, allow ? { value: value ?? '' } : {})
  retire(req)
  log('info', 'chat', `${req.method} ${allow ? 'allowed' : 'denied'}`)
}

// ── Server request intake ──────────────────────────────────────────────────

function onServerRequestMessage(req: {
  id: string
  method: string
  params: Record<string, unknown>
  replayed?: boolean
}): boolean {
  const p = req.params ?? {}
  let sessionId = typeof p.session_id === 'string' ? p.session_id : (activeSession.get() ?? '')
  // BUG-089: resolve the id through the tracked map before filing —
  // (a) a request emitted under an OLD live id during resume rotation lands
  // under a dead key (unmarked AND unanswerable); rebind it to the current
  // live id for the same stored id.
  if (sessionId && !sessionsById.get()[sessionId]) {
    const stored = storedIdFor(sessionId)
    const rebound = stored ? Object.values(sessionsById.get()).find((s) => s.storedId === stored)?.id : undefined
    if (rebound) sessionId = rebound
  }
  // BUG-067: a ''-keyed request can never match any activeSession, so the
  // question would sit unfiled AND unanswerable until the backend's deadline.
  // There is nothing sensible to do with an unaddressable request — log and
  // drop it (the backend's own deadline handles its side).
  if (!sessionId) {
    log('warn', 'chat', `server request ${req.method} has no session_id and no active chat — dropped`)
    return false
  }

  switch (req.method) {
    case 'approval': {
      const item: PendingRequest = {
        id: req.id,
        method: 'approval',
        sessionId,
        command: typeof p.command === 'string' ? p.command.slice(0, 800) : undefined,
        description: typeof p.description === 'string' ? p.description.slice(0, 800) : undefined,
        choices: Array.isArray(p.choices) ? p.choices.map(String) : undefined,
        allowPermanent: p.allow_permanent === true,
        allowSession: p.allow_session === true,
        smartDenied: p.smart_denied === true,
        toolName: typeof p.tool_name === 'string' ? p.tool_name : undefined,
        replayed: req.replayed,
      }
      withPending(sessionId, (list) => [...list, item])
      flagAttention(
        sessionId,
        'input',
        { title: 'Approval needed', body: item.command ?? item.description ?? 'The agent wants to run a command.' },
        // Replayed questions (reconnect/resume) re-mark the row but don't
        // re-notify — the user already heard about this one.
        { suppress: item.replayed },
      )
      return true
    }

    case 'clarify': {
      const item: PendingRequest = {
        id: req.id,
        method: 'clarify',
        sessionId,
        question: typeof p.question === 'string' ? p.question.slice(0, 1000) : undefined,
        options: Array.isArray(p.choices) ? p.choices.map(String).slice(0, 12) : undefined,
        questions: Array.isArray(p.questions)
          ? (p.questions as Array<Record<string, unknown>>).map((q) => ({
              qid: String(q.qid ?? ''),
              question: typeof q.question === 'string' ? q.question.slice(0, 1000) : undefined,
              choices: Array.isArray(q.choices) ? q.choices.map(String).slice(0, 12) : undefined,
              multi_select: q.multi_select === true,
            }))
          : undefined,
        replayed: req.replayed,
      }
      withPending(sessionId, (list) => [...list, item])
      flagAttention(
        sessionId,
        'input',
        { title: 'Agent asks', body: item.question ?? 'Clarification needed' },
        { suppress: item.replayed },
      )
      return true
    }

    case 'sudo':
    case 'secret': {
      const item: PendingRequest = {
        id: req.id,
        method: req.method,
        sessionId,
        command: typeof p.command === 'string' ? p.command.slice(0, 800) : undefined,
        prompt:
          req.method === 'secret'
            ? (typeof p.prompt === 'string' ? p.prompt.slice(0, 500) : `Enter ${String(p.env_var ?? 'secret')}`)
            : (typeof p.command === 'string' ? p.command.slice(0, 500) : 'Elevated access requested'),
        envVar: typeof p.env_var === 'string' ? p.env_var : undefined,
        replayed: req.replayed,
      }
      withPending(sessionId, (list) => [...list, item])
      flagAttention(
        sessionId,
        'input',
        { title: req.method === 'sudo' ? 'Sudo requested' : 'Secret requested', body: item.prompt ?? '' },
        { suppress: item.replayed },
      )
      return true
    }

    // Surfaces the phone has no UI for. Declining (return false) makes the
    // channel answer -32601 so the backend stops waiting instead of burning
    // the full deadline.
    default:
      log('warn', 'chat', `no handler for server request: ${req.method} (${req.id})`)
      return false
  }
}

// ── Event intake ───────────────────────────────────────────────────────────

function upsertToolIn(sessionId: string, t: ToolItem) {
  const s = sessionsById.get()[sessionId]
  if (!s) return
  const list = [...s.tools]
  const i = list.findIndex((x) => x.id === t.id)
  if (i >= 0) list[i] = { ...list[i], ...t }
  else list.push(t)
  patchSession(sessionId, { tools: list.slice(-MAX_TOOLS) })
}

/** True when the chat tab is showing this session's events right now. */
function isShowing(sessionId?: string): boolean {
  if (!sessionId) return false
  return sessionId === activeSession.get() && chatTabFocused.get()
}

/** True when the user can't see the chat (background/inactive). */
function isBackgrounded(): boolean {
  try {
    return AppState.currentState !== 'active'
  } catch {
    return false
  }
}

function clearAttentionLive(liveId: string) {
  const stored = sessionsById.get()[liveId]?.storedId
  if (stored) clearAttention(stored)
}

/**
 * Record an attention state for a session and surface it where the user will
 * see it: an in-app toast when the app is foregrounded, a local push
 * notification when it isn't. Both deep-link to the chat. No-ops when the
 * user is already watching that chat (they saw it happen live), except that
 * `input`/`error` still mark the row — leaving without answering should show
 * yellow, an error they watched stays red until reopened.
 */
function flagAttention(
  liveId: string,
  kind: AttentionKind,
  notify: { title: string; body: string },
  opts?: { suppress?: boolean },
) {
  const s = sessionsById.get()[liveId]
  if (!s?.storedId) {
    // BUG-086: the question belongs to a session this app isn't tracking
    // (automation/CLI on the host started it). It is answerable from the
    // chat screen's aggregate card, so still surface it — toast (or
    // notification when backgrounded) with NO deep link: there is no stored
    // id to open, and no row to mark. Tap just lands on the chat tab.
    if (opts?.suppress) return
    const body = notify.body.replace(/\s+/g, ' ').trim().slice(0, 180)
    if (isBackgrounded()) {
      void notifyLocal(notify.title, body, { screen: 'chat', kind })
    } else {
      pushToast({ kind, title: notify.title, body, storedId: '', chatTitle: '' })
    }
    return
  }
  // "Showing" must mean the user can actually see it: the chat route stays
  // focused while the app is backgrounded, so route-focus alone suppressed
  // every completion notification (the turn-done knock never fired from the
  // app's own UI).
  const watching = isShowing(liveId) && !isBackgrounded()
  if (kind === 'done' && watching) {
    // The user watched the turn land — nothing to draw attention to.
    clearAttention(s.storedId)
  } else {
    markAttention(s.storedId, kind)
  }
  if (opts?.suppress || watching) return
  const body = notify.body.replace(/\s+/g, ' ').trim().slice(0, 180)
  if (isBackgrounded()) {
    void notifyLocal(notify.title, body, { screen: 'chat', storedId: s.storedId, kind })
  } else {
    pushToast({ kind, title: notify.title, body, storedId: s.storedId, chatTitle: s.title })
  }
}

function refreshBadge() {
  void setBadge(pendingCount.get())
}

let chatHooked = false

export function hookChatEvents() {
  if (chatHooked) return
  chatHooked = true

  // Live model/provider tracking (session.info events).
  hookModelState()

  // Server->client requests. Handled separately from events.
  onServerRequest(onServerRequestMessage)

  // Reconnect: every idle session with queued messages gets another chance,
  // and the session ON SCREEN re-syncs. Why the resync: a background freeze
  // kills the socket mid-turn; the turn usually FINISHES server-side while
  // the process is frozen, and those final events never arrive — the screen
  // sits busy and silent until the user switches chats and back (which heals
  // purely because switching resumes). Do that resume here instead: the
  // shared dedupe collapses overlaps and runResume's re-point is guarded, so
  // for an already-healthy screen this is one cheap RPC that changes nothing.
  // (Still-running turns keep their old live id; this covers the dominant
  // finished-while-frozen case — the same one switching healed.)
  isConnected.subscribe((online) => {
    if (!online) return
    for (const id of Object.keys(sessionsById.get())) maybeFlushQueue(id)
    const live = activeSession.get()
    const stored = live ? sessionsById.get()[live]?.storedId : undefined
    if (stored && !isPseudoStoredId(stored)) {
      void resumeOrRecoverOc(stored).catch((e) => log('warn', 'chat', `reconnect resync failed: ${String(e)}`))
    }
  })

  onEvent((e) => {
    const p = (e.payload ?? {}) as Record<string, unknown>

    const eSid = e.session_id
    if (!eSid) return

    // BUG-086: handle `request.cancel` BEFORE the untracked guard below.
    // Foreign live ids (automation/CLI on the host) hold entries in
    // pendingBySession, and the old guard made their withdrawn questions
    // immortal — the card never cleared, pendingCount (footer + OS badge)
    // lied forever. Tracked sessions flow through the same teardown; only
    // the attention/queue release below is a no-op for them when idle.
    if (e.type === 'request.cancel') {
      const rid = String(p.id ?? '')
      const list = pendingBySession.get()[eSid] ?? []
      if (rid && list.some((r) => r.id === rid)) {
        log('info', 'chat', `question withdrawn (${String(p.reason ?? 'unknown')})`)
        withPending(eSid, (l) => l.filter((r) => r.id !== rid))
        if (!(pendingBySession.get()[eSid]?.length)) {
          clearAttentionLive(eSid)
          maybeFlushQueue(eSid)
        }
      }
      return
    }

    const s = sessionsById.get()[eSid]
    if (!s) return // event for a session we're not tracking

    switch (e.type) {
      case 'session.info': {
        // SessionLiveInfo carries `title`; prefer the payload's own session_id
        // when present, otherwise the event's.
        const sid = typeof p.session_id === 'string' && sessionsById.get()[p.session_id] ? p.session_id : eSid
        const title = typeof p.title === 'string' && p.title ? p.title : undefined
        if (title) {
          patchSession(sid, { title })
          patchRowTitle([typeof p.stored_session_id === 'string' ? p.stored_session_id : undefined, storedIdFor(eSid)], title)
        }
        if (typeof p.stored_session_id === 'string' && p.stored_session_id) {
          void rememberStoredId(sid, p.stored_session_id)
        }
        noteSessionInfo({
          model: typeof p.model === 'string' ? p.model : undefined,
          provider: typeof p.provider === 'string' ? p.provider : undefined,
          reasoning_effort: typeof p.reasoning_effort === 'string' ? p.reasoning_effort : undefined,
        })
        break
      }

      case 'session.title': {
        const title = typeof p.title === 'string' ? p.title : undefined
        if (title) {
          patchSession(eSid, { title })
          // The payload's session_id is the STORED key; the row list is keyed
          // by stored ids, so the drawer renames mid-turn too.
          patchRowTitle([storedIdFor(eSid), typeof p.session_id === 'string' ? p.session_id : undefined], title)
        }
        break
      }

      case 'session.reclaimed': {
        // The backend evicted the live session (idle timeout / LRU evict). The
        // transcript is still valid, but the live handle is dead — mark it so
        // the next send transparently resumes instead of failing.
        flushStreams()
        log('warn', 'chat', `session reclaimed: ${String(p.reason)}`)
        patchSession(eSid, { busy: false, detached: true })
        if (isShowing(eSid)) {
          void notifyLocal(
            'Session released',
            `Mochi closed this session (${String(p.reason ?? 'idle')}). It will reconnect when you send.`,
            { screen: 'chat' },
          )
        } else {
          // BUG-088: a mid-turn release ends the turn SILENTLY when the user
          // is elsewhere — no pulse, no dot, nothing. Mark the row so the
          // chat isn't a dead end.
          flagAttention(eSid, 'done', {
            title: 'Session released',
            body: `Mochi closed this session (${String(p.reason ?? 'idle')}). Send a message to reconnect.`,
          })
        }
        break
      }

      case 'session.usage': {
        const usage = p.usage as Record<string, unknown> | undefined
        const text = usage
          ? formatUsage(usage)
          : typeof p.text === 'string'
            ? p.text
            : ''
        if (text) patchSession(eSid, { usage: text })
        break
      }

      case 'todo.updated': {
        const items = (p.todos ?? p.items) as unknown
        if (Array.isArray(items)) {
          patchSession(eSid, {
            todos: items
              .slice(0, 30)
              .map((t) => {
                const o = (t ?? {}) as Record<string, unknown>
                return {
                  text: String(o.text ?? o.title ?? t ?? '').slice(0, 200),
                  done: !!(o.done ?? o.completed ?? o.status === 'done'),
                }
              })
              .filter((t) => t.text),
          })
        }
        break
      }

      case 'message.start': {
        flushStreams()
        // Revive-to-top: a turn starting is activity — bump the chat so the
        // drawer bubbles it (order only; content stays server-authoritative).
        const startStored = sessionsById.get()[eSid]?.storedId
        if (startStored) bumpSessionActivity(startStored)
        // A new turn is in flight — any prior attention marker (green "done",
        // red "error") is stale; the busy pulse takes over until it lands.
        clearAttentionLive(eSid)
        // Re-read: flushStreams just replaced the messages array; the `s`
        // captured at handler top is stale by one flush.
        const cur = sessionsById.get()[eSid]
        if (!cur) break
        const list = cur.messages
        const last = list[list.length - 1]
        if (last?.role === 'assistant' && last.streaming) {
          // BUG-060: a STALE streaming tail (its turn died without a terminal
          // event — killed process, lost frame) would swallow this new row:
          // flushStreams grafts the new turn onto the old bubble. Finalize
          // the stale tail first so each turn renders as its own message.
          const list2 = [...cur.messages]
          list2[list2.length - 1] = freezeThoughts({ ...last, streaming: false })
          patchSession(eSid, { messages: list2 })
        }
        const cur2 = sessionsById.get()[eSid]
        const list2 = cur2?.messages ?? []
        patchSession(eSid, {
          messages: [...list2, { id: nid(), role: 'assistant', text: '', streaming: true, ts: Date.now() }],
        })
        break
      }

      case 'message.delta': {
        const text = String(p.text ?? p.delta ?? '')
        if (text) queueStream(eSid, 'text', text)
        break
      }

      case 'message.interim':
        break

      case 'message.complete': {
        flushStreams()
        // Revive-to-top: same bump as message.start — covers turns whose
        // start event was missed (reconnect/replay gap).
        const doneStored = sessionsById.get()[eSid]?.storedId
        if (doneStored) bumpSessionActivity(doneStored)
        const terminal = isTerminalComplete(p)
        const text = typeof p.text === 'string' ? p.text : ''
        const cur = sessionsById.get()[eSid]
        if (!cur) break
        const list = [...cur.messages]
        let finalJoined = ''
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].role !== 'assistant' || !list[i].streaming) continue
          const failed = p.status === 'error' || !!p.error
          let done: ChatMessage = {
            ...list[i],
            streaming: !terminal,
            ...(terminal ? { status: failed ? 'failed' : 'ok' } : {}),
            ...(terminal && failed ? { error: String(p.error ?? p.failure_reason ?? 'Turn failed') } : {}),
          }
          if (text) {
            if (terminal) {
              // Server-sent final text supersedes the streamed segments' text.
              const segs = (done.segments ?? []).map((seg) => ({ ...seg }))
              const lastTextIdx = segs.map((seg) => seg.kind).lastIndexOf('text')
              if (lastTextIdx >= 0) segs[lastTextIdx] = { ...segs[lastTextIdx], text: text.slice(0, HISTORY_TEXT_MAX) }
              else segs.push({ kind: 'text', text: text.slice(0, HISTORY_TEXT_MAX) })
              done = { ...done, segments: segs }
            } else {
              // Non-terminal mirror: append inside the still-streaming bubble
              // instead of closing `streaming` and spawning a second message.
              const segs = (done.segments ?? []).map((seg) => ({ ...seg }))
              const lastSeg = segs[segs.length - 1]
              if (lastSeg?.kind === 'text') {
                segs[segs.length - 1] = { ...lastSeg, text: `${lastSeg.text}\n${text}`.slice(0, HISTORY_TEXT_MAX) }
              } else {
                segs.push({ kind: 'text', text: text.slice(0, HISTORY_TEXT_MAX) })
              }
              done = { ...done, segments: segs }
            }
          }
          // Media extraction runs AFTER the supersede, in place: @image:/
          // @file: directives and markdown images in the final text become
          // media segments directly after their source segment. Idempotent —
          // markers are stripped, so a later pass (history reload) is a no-op.
          const base: ChatSegment[] = done.segments ?? (done.text ? [{ kind: 'text', text: done.text }] : [])
          const extracted = extractMedia(base)
          finalJoined = joinedTextOf(extracted).slice(0, HISTORY_TEXT_MAX)
          done = { ...done, segments: extracted, text: finalJoined }
          list[i] = terminal ? freezeThoughts(done) : done
          break
        }
        // BUG-061: the finalize loop only updates an EXISTING streaming row —
        // if message.start was missed (a reconnect/replay gap on a remote
        // backend), the server's final answer was discarded while busy flipped
        // false. Append it as a completed message instead.
        if (!finalJoined && text) {
          const failed = p.status === 'error' || !!p.error
          list.push({
            id: nid(),
            role: 'assistant',
            text: stripMediaFromText(text).slice(0, HISTORY_TEXT_MAX),
            streaming: !terminal,
            ts: Date.now(),
            ...(terminal && failed ? { status: 'failed' as const, error: String(p.error ?? p.failure_reason ?? 'Turn failed') } : {}),
          })
        }
        if (list.length) patchSession(eSid, { messages: list })
        if (!terminal) break
        patchSession(eSid, {
          tools: cur.tools.map((t) => (t.status === 'running' ? { ...t, status: 'done' as const } : t)),
          busy: false,
        })
        schedulePersist(eSid)
        maybeFlushQueue(eSid)
        if (list.length <= 2) void refreshProjects({ force: true })
        const failed = p.status === 'error' || !!p.error
        // Re-derived from the STRIPPED text segments (fallback: raw server
        // text minus markers) so attention bodies never carry @file: noise.
        const finalText = finalJoined || stripMediaFromText(text)
        flagAttention(
          eSid,
          failed ? 'error' : 'done',
          {
            title: failed ? 'Turn failed' : 'Agent replied',
            body: failed ? String(p.error ?? p.failure_reason ?? 'Turn failed') : finalText,
          },
        )
        // Mascot: error on a failed turn; on success the hook promotes to a
        // celebration when its own busy-start says the turn ran ≥30s.
        mochiMoment.set({ kind: failed ? 'error' : 'success', sid: eSid, at: Date.now() })
        break
      }

      case 'thinking.delta':
      case 'reasoning.delta': {
        const text = String(p.text ?? p.delta ?? '')
        if (text) queueStream(eSid, 'thinking', text)
        break
      }

      case 'tool.start': {
        const id = String(p.tool_id ?? p.id ?? '')
        upsertToolIn(eSid, {
          id: id || nid(),
          name: String(p.name ?? 'tool'),
          preview: p.preview ? String(p.preview).slice(0, 200) : undefined,
          status: 'running',
        })
        break
      }

      case 'tool.complete': {
        const id = String(p.tool_id ?? p.id ?? '')
        const failed = p.status === 'failed' || !!p.error
        if (!id) {
          const name = String(p.name ?? '')
          if (name) {
            const list = [...s.tools]
            const i = [...list].reverse().findIndex((t) => t.name === name && t.status === 'running')
            if (i >= 0) {
              const idx = list.length - 1 - i
              list[idx] = { ...list[idx], status: failed ? 'failed' : 'done', durationS: typeof p.duration_s === 'number' ? p.duration_s : list[idx].durationS }
              patchSession(eSid, { tools: list })
            }
          }
          break
        }
        upsertToolIn(eSid, {
          id,
          name: String(p.name ?? s.tools.find((t) => t.id === id)?.name ?? 'tool'),
          preview: p.preview ? String(p.preview).slice(0, 200) : undefined,
          durationS: typeof p.duration_s === 'number' ? p.duration_s : undefined,
          status: failed ? 'failed' : 'done',
        })
        break
      }

      case 'background.complete': {
        flushStreams()
        patchSession(eSid, { busy: false })
        maybeFlushQueue(eSid)
        log('info', 'chat', `background complete: ${JSON.stringify(p).slice(0, 200)}`)
        flagAttention(
          eSid,
          'done',
          { title: 'Background task done', body: String(p.text ?? JSON.stringify(p)) },
        )
        // Mascot celebration branch of the map's success entry (a background
        // win only animates when this chat is the one on screen — the hook's
        // land-time sid gate).
        mochiMoment.set({ kind: 'celebration', sid: eSid, at: Date.now() })
        break
      }

      case 'status.update': {
        if (p.busy === false) {
          flushStreams()
          patchSession(eSid, { busy: false })
          maybeFlushQueue(eSid)
        }
        break
      }

      case 'error': {
        flushStreams()
        const msg = String(p.message ?? p.error ?? 'Gateway error')
        const cur = sessionsById.get()[eSid]
        if (!cur) break
        // OPENCODE-MODE: gateway errors land on the hermes spine that every
        // chat still mints for identity — session.create pre-warms a hermes
        // AIAgent, which cannot start on an opencode-only phone (no hermes
        // model configured). That failure is spine noise, not this chat's
        // turn: OpenCode turns own their own failure surface (the OC hooks'
        // complete()), so the failed bubble, attention flag, mascot error
        // and queue flush are all skipped. flushStreams() above STILL runs
        // on purpose — it lands buffered OC answer text, not error state.
        if (thinkerForChat(cur.storedId) === 'opencode') break
        const list = [...cur.messages]
        const last = list[list.length - 1]
        if (last?.streaming) {
          list[list.length - 1] = freezeThoughts({
            ...last,
            streaming: false,
            // BUG-010: keep any partial text but MARK the failure — the old
            // code silently discarded the error (a half-answered turn looked
            // complete: no failed marker, no error surface) or, on an empty
            // bubble, rendered the raw error string as the agent's answer
            // with copy/Listen buttons attached.
            ...(last.text ? {} : { text: msg }),
            status: 'failed',
            error: msg,
          })
        } else {
          list.push({ id: nid(), role: 'assistant', text: msg, ts: Date.now(), status: 'failed', error: msg })
        }
        patchSession(eSid, { messages: list, busy: false })
        schedulePersist(eSid)
        flagAttention(eSid, 'error', { title: 'Turn failed', body: msg })
        mochiMoment.set({ kind: 'error', sid: eSid, at: Date.now() })
        // A failed turn still ends the turn — queued follow-ups go out.
        maybeFlushQueue(eSid)
        break
      }

      case 'notice': {
        const msg = String(p.message ?? '')
        if (msg && isBackgrounded()) void notifyLocal('Mochi', msg.slice(0, 180), { screen: 'chat' })
        break
      }
    }
  })
}

function formatUsage(u: Record<string, unknown>): string {
  const total = Number(u.total ?? 0)
  const input = Number(u.input ?? 0)
  const output = Number(u.output ?? 0)
  const cost = typeof u.cost === 'number' ? u.cost : undefined
  const parts = [`${total.toLocaleString()} tok`]
  if (input) parts.push(`in ${input.toLocaleString()}`)
  if (output) parts.push(`out ${output.toLocaleString()}`)
  if (cost !== undefined) parts.push(`$${cost.toFixed(3)}`)
  return parts.join(' · ')
}

// ── Server-list reconciliation (BUG-025) ───────────────────────────────────
// Chats deleted elsewhere (another device, a serve reinstall) used to haunt
// the drawer forever: nothing pruned sessionsById against sessionRows, so
// the local entry survived until an app restart — and tapping it always
// failed to the retry banner. When a COMPLETE server list is in hand (a
// truncated one proves nothing about absence), drop tracked sessions whose
// stored id is absent — except the chat on screen and provisional windows.
// Sessions opened through a NON-launch profile (a bot's canonical Bot Chat,
// or one of its Hermes task sessions). Two jobs:
//  1. the launch-profile session list cannot prove anything about them, so
//     reconciliation must never evict them (that also deleted their cached
//     transcript / device-only tool log);
//  2. EVERY later resume of such a stored id (boot paint, notification tap,
//     attention hop) must carry the owning `profile`, or the gateway searches
//     the launch DB and answers "session not found" — the bot-chat bug.
const serverOnlyStoredIds = new Set<string>()
const serverOnlyProfiles = new Map<string, string>()
const SERVER_ONLY_MAP_KEY = 'hermes.serverOnlySessions.v1'
let serverOnlyProfilesLoaded = false
let loadingServerOnlyProfiles: Promise<void> | null = null

function trackServerOnlySessionNow(storedId: string, profile?: string) {
  if (!storedId || isPseudoStoredId(storedId)) return
  serverOnlyStoredIds.add(storedId)
  if (profile) serverOnlyProfiles.set(storedId, profile)
}

async function loadServerOnlyProfiles(): Promise<void> {
  if (serverOnlyProfilesLoaded) return
  if (!loadingServerOnlyProfiles) {
    loadingServerOnlyProfiles = (async () => {
      try {
        const raw = await AsyncStorage.getItem(SERVER_ONLY_MAP_KEY)
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          for (const [id, profile] of Object.entries(parsed)) {
            if (typeof id === 'string' && typeof profile === 'string' && profile) {
              serverOnlyStoredIds.add(id)
              serverOnlyProfiles.set(id, profile)
            }
          }
        }
      } catch {
        /* best-effort: a missing/corrupt map only loses link routing */
      } finally {
        serverOnlyProfilesLoaded = true
        loadingServerOnlyProfiles = null
      }
    })()
  }
  await loadingServerOnlyProfiles
}

function persistServerOnlyProfiles(): void {
  const out: Record<string, string> = {}
  for (const [id, profile] of serverOnlyProfiles) out[id] = profile
  void AsyncStorage.setItem(SERVER_ONLY_MAP_KEY, JSON.stringify(out)).catch(() => {})
}

/** Register a session that lives on a NON-launch profile. `profile` makes all
 *  future resumes of this stored id profile-scoped even when the caller has no
 *  profile in hand. */
export function trackServerOnlySession(storedId: string, profile?: string) {
  trackServerOnlySessionNow(storedId, profile)
  if (profile) persistServerOnlyProfiles()
}

/** The owning profile of a non-launch session, if we ever saw one. */
async function profileForServerOnlySession(storedId: string): Promise<string | undefined> {
  if (!serverOnlyProfilesLoaded) await loadServerOnlyProfiles()
  return serverOnlyProfiles.get(storedId)
}

/**
 * Synchronous membership test for the server-only set — the drawer's
 * Sessions list uses it to keep bot conversations out of Recent Chats.
 *
 * Why this set is the right marker for in-memory sessions: `sessionsById`
 * entries carry no profile column, so a row-based classifier cannot tell a
 * Bot Chat opened this run from an ordinary chat. But EVERY bot chat enters
 * memory through `openBotChat` / `openServerSession`, and both register
 * their stored id here (with the owning profile) before the session lands
 * in `sessionsById`. A bot chat the app has never opened this run has no
 * in-memory entry at all, so it cannot leak through the local list either.
 */
export function isServerOnlySession(storedId: string): boolean {
  return !!storedId && serverOnlyStoredIds.has(storedId)
}

/** The bot profile that owns a server-only session, when one was recorded. */
export function serverOnlyProfileForSession(storedId: string): string | undefined {
  return serverOnlyProfiles.get(storedId)
}

sessionRows.subscribe((rows) => {
  if (!rows.length || !sessionListComplete.get()) return
  const active = activeSession.get()
  const map = sessionsById.get()
  const present = new Set(rows.map((r) => r.id))
  let changed = false
  let pendChanged = false
  const next = { ...map }
  const pend = { ...pendingBySession.get() }
  for (const [liveId, s] of Object.entries(map)) {
    if (liveId === active || s.provisional || liveId.startsWith('pending:')) continue
    if (present.has(s.storedId) || serverOnlyStoredIds.has(s.storedId) || thinkerForChat(s.storedId) === 'opencode') continue
    delete next[liveId]
    changed = true
    if (pend[liveId]) {
      delete pend[liveId]
      pendChanged = true
    }
    if (s.storedId && !isPseudoStoredId(s.storedId)) {
      clearAttention(s.storedId)
      // BUG-066: the chat is gone server-side — drop its cached transcript
      // too, or the AsyncStorage blob (up to 300 messages) persists forever
      // (the user can no longer trigger forgetSession on a chat that isn't
      // even listed).
      void dropCachedTranscript(s.storedId)
    }
  }
  if (changed) sessionsById.set(next)
  if (pendChanged) pendingBySession.set(pend)
})

export { refreshBadge }

// Keep an unused empty draft chat aligned with the user's selected/created
// project: if they materialized a blank draft (e.g. picked a model) before
// creating or switching projects and then start chatting without tapping
// "+ New chat", move the empty draft into the newly active project.
let lastObservedProjectId: string | null = activeProjectIdAtom.get()
let pendingDraftRehome: Promise<void> = Promise.resolve()
activeProjectIdAtom.listen((nextPid) => {
  if (nextPid === lastObservedProjectId) return
  lastObservedProjectId = nextPid
  const curId = activeSession.get()
  const cur = curId ? sessionsById.get()[curId] : undefined
  if (!curId || !cur || cur.provisional || cur.busy || cur.messages.length > 0 || activeBotAtom.get()) return
  const curSessionId = curId
  const stored = cur.storedId
  if (!stored || !unusedDraftStoredIds.has(stored)) return
  const task = (async () => {
    try {
      if (thinkerForChat(stored) === 'opencode') {
        const ocId = await ocSessionFor(stored).catch(() => null)
        if (ocId) {
          const targetDir = await ocSessionDirectory()
          if (targetDir) {
            await ocMoveSession(ocId, targetDir)
            noteOcSessionDir(ocId, targetDir)
            invalidateOcSessionsCache()
          }
        }
      }
      const cwd = await ensureActiveProjectCwd()
      if (!cwd) {
        // Home has no folder association. Do not silently move a draft into
        // the embedded workspace root (which the tree would classify as a
        // Workspace project); discard this empty draft and mint an unfiled
        // one instead.
        if (activeProjectIdAtom.get() === null && activeSession.get() === curSessionId) {
          const discardDraft = async () => {
            if (thinkerForChat(stored) !== 'opencode') {
              try {
                await rpc('session.close', { session_id: curSessionId })
              } catch {
                // A not-yet-built or already-closed draft has no durable row.
              }
            }
            await forgetSession(curSessionId)
            await newChat()
          }
          void discardDraft().catch(() => {})
        }
        return
      }
      if (!isPseudoStoredId(stored)) {
        if (thinkerForChat(stored) === 'opencode') {
          // OpenCode chats have no Hermes session row; keep the local
          // optimistic drawer row scoped to the new project instead.
          const pid = activeProjectIdAtom.get()
          const title = sessionsById.get()[curSessionId]?.title || 'New chat'
          const rows = sessionRows.get()
          if (rows.some((r) => r.id === stored)) {
            sessionRows.set(rows.map((r) =>
              r.id === stored ? { ...r, project_id: pid ?? undefined, cwd } : r,
            ))
          } else {
            upsertOptimisticRow(stored, title, { project_id: pid ?? undefined, cwd })
          }
        } else {
          // An explicit server-side move clears its detach marker. Re-read the
          // tree on success so the chat is grouped normally right away; a
          // failed move (offline) must not refresh a stale tree.
          await rpc('session.workspace.move', { session_key: stored, cwd })
            .then(() => refreshProjects({ force: true }))
            .catch(() => {})
        }
      }
    } catch {
      // If moving the unused draft fails, drop back to a clean provisional chat
      // so the first prompt still creates in the active project.
      if (activeSession.get() === curSessionId && (sessionsById.get()[curSessionId]?.messages.length ?? 0) === 0) {
        void newChat().catch(() => {})
      }
    }
  })()
  pendingDraftRehome = task
})
