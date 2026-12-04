/**
 * OpenCode turn runner (OPENCODE-MODE contract — see .build/OPENCODE-MODE.md).
 *
 * One function, `runOpencodeTurn`, drives a whole chat turn: ensure server,
 * map the chat's persistent handle to an OpenCode session, submit the prompt,
 * pump the SSE stream, and call hooks that the UI feeds from chat.ts's own
 * reducers. It owns NO UI state — the hooks write chat.ts's atoms, so the
 * transcript renders with the exact same components as hermes turns.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import {
  ocActiveSessions,
  ocCreateSession,
  ocEnsureServer,
  ocGetSession,
  ocHistory,
  ocListForms,
  ocListPermissions,
  ocPrompt,
  ocRunCommand,
  ocSessionDir,
  ocSetModel,
  ocMoveSession,
  ocStream,
  describeOcError,
  type OcEvent,
  type OcPermissionRequest,
  type OcSession,
} from './opencodeClient'
import { ocDefaultPickModelRef, parseOcDefaultPick, type OcDefaultPick } from './ocDefaultPick'
import { extractOcEventSessionId, parseOcForm, type OcFormInfo } from './ocForm'
import { findOcTurnAssistant, mapOcHistory, type OcHistoryRow } from './ocHistory'
import { loadOcCommands } from './ocCommands'
import {
  OC_ACTIVITY_CAP_MS,
  OC_IDLE_SILENCE_MS,
  computeOcSilenceLimitMs,
  decideOcDisconnectAction,
  ocReconnectDelayMs,
} from './ocTurnWatchdog'
import { log } from './log'
// BUG-149: session mints carry the active project's cwd, exactly like
// createSession does for hermes chats (chat.ts is mode-agnostic here —
// workspace's atoms are the same source the hermes create reads).
import { ensureActiveProjectCwd } from './workspace'
import { normalizeProjectPath, workspaceHostToGuestPath } from './projectScope'
import { getEmbeddedGateway } from './mochiRuntime'
import { connConfig } from './gateway'

const MAP_KEY = 'hermes.opencode.map.v1'

/** Bumped when a form/permission is resolved locally or over SSE. Reconnect
 *  snapshots use it to discard stale list responses. */
let ocInteractiveRevision = 0
export function noteOcInteractiveChanged(): void {
  ocInteractiveRevision++
}
export function ocInteractiveRevisionValue(): number {
  return ocInteractiveRevision
}

// ── chat handle ↔ opencode session map ──────────────────────────────────────

async function readMap(): Promise<Record<string, string>> {
  try {
    const raw = await AsyncStorage.getItem(MAP_KEY)
    return raw ? (JSON.parse(raw) as Record<string, string>) : {}
  } catch {
    return {}
  }
}

async function writeMap(map: Record<string, string>): Promise<void> {
  try {
    await AsyncStorage.setItem(MAP_KEY, JSON.stringify(map))
  } catch {}
}

export async function ocSessionFor(mapKey: string): Promise<string | null> {
  if (!mapKey) return null
  const map = await readMap()
  return map[mapKey] ?? null
}

export async function ocRememberSession(mapKey: string, ocId: string): Promise<void> {
  if (!mapKey || !ocId) return
  const map = await readMap()
  map[mapKey] = ocId
  await writeMap(map)
}

export async function ocForgetSession(mapKey: string): Promise<void> {
  if (!mapKey) return
  const map = await readMap()
  delete map[mapKey]
  await writeMap(map)
}

/** Reverse lookup: find an existing local chat handle (`storedId`) mapped to `ocId`, if any. */
export async function findStoredIdForOcSession(ocId: string, liveKeys?: Iterable<string>): Promise<string | null> {
  if (!ocId) return null
  const map = await readMap()
  const candidates: string[] = []
  for (const [k, v] of Object.entries(map)) {
    if (v === ocId) candidates.push(k)
  }
  if (!candidates.length) return null
  if (liveKeys) {
    const liveSet = new Set(liveKeys)
    const liveMatch = candidates.find((k) => liveSet.has(k))
    if (liveMatch) return liveMatch
  }
  return candidates[candidates.length - 1]
}

// ── per-chat model picks ───────────────────────────────────────────────────
// Server mode applies picks live via ocSetModel, but the pick must also
// survive restarts so the chip keeps showing it. Same AsyncStorage, own key.

const PICK_KEY = 'hermes.opencode.picks.v1'
/** App-wide default for NEW OpenCode chats (`All sessions` in the picker). */
const DEFAULT_PICK_KEY = 'hermes.opencode.defaultPick.v1'

async function readPicks(): Promise<Record<string, string>> {
  try {
    const raw = await AsyncStorage.getItem(PICK_KEY)
    return raw ? (JSON.parse(raw) as Record<string, string>) : {}
  } catch {
    return {}
  }
}

/** The model picked for a chat (storedId-keyed), or null. */
export async function ocPickFor(storedId: string): Promise<string | null> {
  if (!storedId) return null
  try {
    const map = await readPicks()
    return map[storedId] ?? null
  } catch {
    return null
  }
}

export async function rememberOcPick(storedId: string, modelID: string): Promise<void> {
  if (!storedId || !modelID) return
  try {
    const map = await readPicks()
    map[storedId] = modelID
    await AsyncStorage.setItem(PICK_KEY, JSON.stringify(map))
  } catch {}
}

/** The app-persisted default for NEW chats, or null when none was picked. */
export async function readOcDefaultPick(): Promise<OcDefaultPick | null> {
  try {
    return parseOcDefaultPick(await AsyncStorage.getItem(DEFAULT_PICK_KEY))
  } catch {
    return null
  }
}

/** Persist the `All sessions` default (validated + normalized before writing). */
export async function saveOcDefaultPick(pick: OcDefaultPick): Promise<void> {
  const clean = parseOcDefaultPick(pick)
  if (!clean) throw new Error('invalid OpenCode default model pick')
  await AsyncStorage.setItem(DEFAULT_PICK_KEY, JSON.stringify(clean))
}

/**
 * Apply the app default to a freshly minted OC session. Best-effort: a failed
 * switch must not fail the mint/turn (the session still opens on OC's own
 * default, and the warning names the status). The caller awaits this so the
 * first prompt sees the chosen model, not a half-applied default.
 */
export async function applyOcDefaultPick(ocId: string): Promise<void> {
  if (!ocId) return
  const pick = await readOcDefaultPick()
  if (!pick) return
  try {
    await ocSetModel(ocId, pick.providerID, pick.id)
  } catch (e) {
    const status = typeof (e as { status?: unknown })?.status === 'number' ? `HTTP ${(e as { status: number }).status}` : 'request failed'
    log('warn', 'opencode', `default model not applied to the new session (${status})`)
  }
}

/** Re-export for callers that only need the fallback switch. */
export { ocDefaultPickModelRef, parseOcDefaultPick }
export type { OcDefaultPick }

const ocKnownDirs = new Map<string, string>()

export function noteOcSessionDir(ocId: string, dir?: string): void {
  const clean = normalizeProjectPath(dir)
  if (ocId && clean) ocKnownDirs.set(ocId, clean)
}

export function rememberOcSessionDirs(rows: readonly OcSession[]): void {
  for (const r of rows) {
    const d = ocSessionDir(r)
    if (r.id && d) noteOcSessionDir(r.id, d)
  }
}

/** The selected project's folder as the OpenCode guest sees it.
 *
 * The app/project DB stores the Android host spelling for grouping. OpenCode
 * runs inside proot, where the same folder is `/workspace/<rel>`; sending the
 * host spelling caused newer servers to keep their `/workspace` default.
 */
export async function ocSelectedProjectCwd(): Promise<string | undefined> {
  const host = await ensureActiveProjectCwd()
  if (!host) return undefined
  if (host === '/workspace') return '/workspace'
  if (host.startsWith('/workspace/')) return host
  try {
    const gw = await getEmbeddedGateway()
    const workspace = gw?.workspace
    const connHost = connConfig.get()?.host ?? ''
    const isLocal = connHost.startsWith('127.0.0.1') || connHost.startsWith('localhost')
    if (gw?.running && workspace && isLocal) {
      const guest = workspaceHostToGuestPath(host, workspace)
      if (guest) return guest
      // Android aliases /data/data/<pkg> ↔ /data/user/0/<pkg> across callers;
      // fall back to the `.hermes/workspace/` suffix when inside the embedded guest.
      const marker = '/.hermes/workspace/'
      const idx = normalizeProjectPath(host).lastIndexOf(marker)
      if (idx >= 0) {
        const rel = normalizeProjectPath(host).slice(idx + marker.length)
        if (rel) return `/workspace/${rel}`
      }
    }
  } catch {
    // Remote/legacy callers keep the host path they supplied.
  }
  return host
}

/**
 * THE directory a new OpenCode session opens in: the selected project's GUEST
 * folder when one exists (always wins — no silent workspace fallback), else
 * the embedded gateway's guest `/workspace`. Remote gateways keep their own
 * default (undefined), exactly as before.
 */
export async function ocSessionDirectory(): Promise<string | undefined> {
  const selected = await ocSelectedProjectCwd()
  if (selected) return selected
  try {
    const gw = await getEmbeddedGateway()
    const host = connConfig.get()?.host ?? ''
    const isLocal = host.startsWith('127.0.0.1') || host.startsWith('localhost')
    if (!gw?.running || !gw.workspace || !isLocal) return undefined
    // OpenCode itself runs in the guest: Personal is the guest workspace,
    // not the Android host spelling and never /root.
    return '/workspace'
  } catch {
    return undefined
  }
}

/**
 * Create an OpenCode session in `directory` and verify its reported location.
 * Both `ensureOcSession` (first prompt) and `ModelPickerSheet` (model pick on
 * a new chat) go through this so neither can drift or skip the move repair.
 */
export async function createVerifiedOcSession(title: string, directory?: string): Promise<OcSession> {
  const created = await ocCreateSession(title, directory)
  if (!created?.id) throw new Error('OpenCode did not return a session id')
  const want = normalizeProjectPath(directory)
  if (want) {
    let actual = ocSessionDir(created)
    if (!actual) {
      try {
        actual = ocSessionDir(await ocGetSession(created.id))
      } catch {
        // Best-effort probe; fall through to repair attempt below.
      }
    }
    if (!actual || normalizeProjectPath(actual) !== want) {
      try {
        await ocMoveSession(created.id, want)
        log('info', 'opencode', `session ${created.id} moved ${actual ?? 'unknown'} -> ${want}`)
        actual = want
        noteOcSessionDir(created.id, want)
        return {
          ...created,
          directory: want,
          location: { ...created.location, directory: want },
        }
      } catch (e) {
        log('warn', 'opencode', `session directory verification/move failed: ${String(e)}`)
      }
    }
    noteOcSessionDir(created.id, actual ?? want)
  } else {
    const actual = ocSessionDir(created)
    if (actual) noteOcSessionDir(created.id, actual)
  }
  return created
}

async function ensureOcSession(mapKey: string, title: string): Promise<string> {
  const existing = await ocSessionFor(mapKey)
  if (existing) return existing
  // BUG-149: the mint files the session under the selected project (or the
  // embedded workspace) so the drawer can group it (projectIdForCwd(row.directory)).
  const directory = await ocSessionDirectory()
  const created = await createVerifiedOcSession(title.slice(0, 80) || 'Moch chat', directory)
  await ocRememberSession(mapKey, created.id)
  // `All sessions` default: apply to every newly minted session, best-effort.
  await applyOcDefaultPick(created.id)
  return created.id
}

// ── hooks ────────────────────────────────────────────────────────────────────

export interface OcPermissionInfo {
  id: string
  action: string
  resources: string[]
  message?: string
}

export interface OcTurnHooks {
  /** A new assistant row should begin (streaming). */
  start(): void
  text(delta: string): void
  /** Replace the current streaming answer after authoritative history catch-up. */
  replaceAnswer(answer: OcHistoryRow): void
  thinking(delta: string): void
  tool(id: string, name: string, phase: 'running' | 'done' | 'failed', preview?: string, durationS?: number): void
  permission(req: OcPermissionInfo): void
  /** A pending permission request was answered or disappeared server-side. */
  permissionResolved?: (requestId: string) => void
  /** The `question` tool opened an interactive form prompt for the user. */
  question?: (form: OcFormInfo) => void
  /** A pending form prompt was answered or cancelled on the server. */
  questionResolved?: (formId: string) => void
  /** The turn reached a terminal state. `text` is the final assistant text (may be empty). */
  complete(text: string, failed: boolean, error?: string): void
}

export interface OcTurnOptions {
  /** The chat's PERSISTENT handle (hermes storedId) — never the volatile live sid. */
  mapKey: string
  /** Title used when creating the OpenCode session (first turn). */
  title?: string
  text: string
  /**
   * Official OpenCode command turn (issue 16): when set, POST
   * /api/session/:id/command {name, text} instead of a plain prompt, AFTER
   * the session is ensured. Output still streams over the same SSE pump, so
   * the transcript renders exactly like a normal OC turn.
   */
  command?: { name: string; text: string }
  hooks: OcTurnHooks
  /** Polled between events; true aborts the pump (user pressed stop). */
  isCancelled?: () => boolean
  /** Optional external AbortSignal — aborting it aborts the SSE connection. */
  signal?: AbortSignal
}

const TOOL_PREVIEW_MAX = 200

function previewOf(input: unknown): string | undefined {
  if (input === null || input === undefined) return undefined
  const s = typeof input === 'string' ? input : JSON.stringify(input)
  return s ? s.slice(0, TOOL_PREVIEW_MAX) : undefined
}

function parseOcPermission(raw: OcPermissionRequest, sessionId: string): OcPermissionInfo | null {
  if (!raw || typeof raw.id !== 'string' || !raw.id || raw.sessionID !== sessionId) return null
  return {
    id: raw.id,
    action: typeof raw.action === 'string' ? raw.action : '',
    resources: Array.isArray(raw.resources) ? raw.resources.map(String) : [],
    ...(typeof raw.message === 'string' && raw.message ? { message: raw.message } : {}),
  }
}

/**
 * Drive one turn end-to-end. Throws only on setup failures (server down,
 * session creation failed) — stream/turn errors arrive via `complete(_, true)`.
 */
export async function runOpencodeTurn(opts: OcTurnOptions): Promise<void> {
  const { mapKey, text, hooks, isCancelled, signal } = opts
  const ensured = await ocEnsureServer()
  if (!ensured.ok) throw new Error(ensured.error || 'The OpenCode server is not running')
  // The server (re)started or was re-attached — refresh the official command
  // registry so the palette and the command dispatch see the live list.
  // Fire-and-forget: never delay or fail the turn over the palette cache.
  void loadOcCommands({ force: true }).catch(() => {})

  const ocId = await ensureOcSession(mapKey, opts.title || text.slice(0, 60))
  if (isCancelled?.()) return

  // Watch and reconnect SSE across long tool generation, retries, or brief drops.
  let started = false
  let hasActivity = false
  let turnDone = false
  let failed = false
  let errorMsg: string | undefined
  let finalText = ''
  let compacting = false
  let retryAtMs: number | null = null
  let rebindCount = 0
  let turnStartedAtMs = 0
  let needsHistorySync = false
  let historySynced = false
  const toolNames = new Map<string, string>()
  const toolStartTs = new Map<string, number>()
  let cancelPoll: ReturnType<typeof setInterval> | null = null
  let silenceTimer: ReturnType<typeof setTimeout> | null = null
  let cap: ReturnType<typeof setTimeout> | null = null
  let interactiveTimer: ReturnType<typeof setTimeout> | null = null
  let interactiveSyncInFlight = false
  let resolveSilent: (v: 'silent') => void = () => {}
  let attemptController: AbortController | null = null
  let disposed = false

  const abortExternal = () => {
    disposed = true
    attemptController?.abort()
    resolveSilent('silent')
  }
  if (signal) {
    if (signal.aborted) abortExternal()
    else {
      try { signal.addEventListener('abort', abortExternal, { once: true }) } catch {}
    }
  }

  const finishOnce = (() => {
    let called = false
    return () => {
      if (called) return
      called = true
      disposed = true
      if (cancelPoll) clearInterval(cancelPoll)
      if (silenceTimer) clearTimeout(silenceTimer)
      if (cap) clearTimeout(cap)
      if (interactiveTimer) clearTimeout(interactiveTimer)
      if (signal) {
        try { signal.removeEventListener('abort', abortExternal) } catch {}
      }
      attemptController?.abort()
    }
  })()

  // Events in flight: track active tool calls, compaction, scheduled retries,
  // and interactive prompts (permission / form question) so silent gaps during
  // slow reasoning or large tool writes wait generously and probe OpenCode
  // before failing.
  const activeTools = new Set<string>()
  const awaitingUser = new Set<string>()
  const pendingPermissions = new Map<string, OcPermissionInfo>()
  let lastSilenceLimitMs = OC_IDLE_SILENCE_MS
  const armSilence = () => {
    if (silenceTimer) {
      clearTimeout(silenceTimer)
      silenceTimer = null
    }
    if (disposed || turnDone) return
    const limit = computeOcSilenceLimitMs({
      awaitingUserCount: awaitingUser.size,
      activeToolCount: activeTools.size,
      compacting,
      retryAtMs,
    })
    if (limit === null) return
    lastSilenceLimitMs = limit
    silenceTimer = setTimeout(() => resolveSilent('silent'), limit)
  }

  const armActivityCap = () => {
    if (cap) {
      clearTimeout(cap)
      cap = null
    }
    if (disposed || turnDone || awaitingUser.size > 0) return
    cap = setTimeout(() => resolveSilent('silent'), OC_ACTIVITY_CAP_MS)
  }

  const armInteractiveSync = () => {
    if (interactiveTimer) return
    if (disposed || turnDone || awaitingUser.size === 0) return
    interactiveTimer = setTimeout(() => {
      interactiveTimer = null
      void syncInteractive()
    }, 5_000)
  }

  const syncInteractive = async () => {
    if (interactiveSyncInFlight || disposed || turnDone) return
    interactiveSyncInFlight = true
    const revision = ocInteractiveRevision
    const formKeysBefore = new Set([...awaitingUser].filter((k) => k.startsWith('form:')))
    const permKeysBefore = new Set([...awaitingUser].filter((k) => k.startsWith('perm:')))
    try {
      const [formsResult, permsResult] = await Promise.allSettled([
        ocListForms(ocId),
        ocListPermissions(ocId),
      ])
      if (disposed || turnDone || revision !== ocInteractiveRevision) return

      if (formsResult.status === 'fulfilled' && Array.isArray(formsResult.value)) {
        const forms = formsResult.value
          .map(parseOcForm)
          .filter((f): f is OcFormInfo => f !== null)
        const liveIds = new Set(forms.map((f) => f.id))
        for (const key of formKeysBefore) {
          const id = key.slice('form:'.length)
          if (liveIds.has(id)) continue
          awaitingUser.delete(key)
          hooks.questionResolved?.(id)
        }
        for (const form of forms) {
          const key = `form:${form.id}`
          if (awaitingUser.has(key)) continue
          awaitingUser.add(key)
          hooks.question?.(form)
        }
      }

      if (permsResult.status === 'fulfilled' && Array.isArray(permsResult.value)) {
        const perms = permsResult.value
          .map((p) => parseOcPermission(p, ocId))
          .filter((p): p is OcPermissionInfo => p !== null)
        const liveIds = new Set(perms.map((p) => p.id))
        for (const key of permKeysBefore) {
          const id = key.slice('perm:'.length)
          if (liveIds.has(id)) continue
          awaitingUser.delete(key)
          pendingPermissions.delete(id)
          hooks.permissionResolved?.(id)
        }
        for (const req of perms) pendingPermissions.set(req.id, req)
        const first = pendingPermissions.values().next().value as OcPermissionInfo | undefined
        if (first) hooks.permission(first)
      }
    } finally {
      interactiveSyncInFlight = false
      armSilence()
      armActivityCap()
      armInteractiveSync()
    }
  }

  const onEvent = (e: OcEvent) => {
    const d = e.data || {}
    if (extractOcEventSessionId(d) !== ocId) return
    rebindCount = 0
    switch (e.type) {
      case 'session.text.started':
      case 'session.reasoning.started':
      case 'session.step.started': {
        hasActivity = true
        retryAtMs = null
        if (!started) {
          hooks.start()
          started = true
        }
        break
      }
      case 'session.text.delta': {
        retryAtMs = null
        const delta = String(d.delta ?? '')
        if (delta) {
          finalText += delta
          if (!started) {
            hooks.start()
            started = true
          }
          hasActivity = true
          hooks.text(delta)
        }
        break
      }
      case 'session.reasoning.delta': {
        retryAtMs = null
        const delta = String(d.delta ?? '')
        if (delta) {
          if (!started) {
            hooks.start()
            started = true
          }
          hasActivity = true
          hooks.thinking(delta)
        }
        break
      }
      case 'session.tool.input.started': {
        retryAtMs = null
        // The FIRST signal a tool exists. Show the row NOW — waiting for
        // .called hid long tools (big file writes) for their whole input
        // phase, so a turn could die with the tool never rendered at all.
        const id = String(d.id ?? '')
        if (!id) break
        const name = String(d.name ?? 'tool')
        toolNames.set(id, name)
        activeTools.add(id)
        toolStartTs.set(id, Date.now())
        if (!started) {
          hooks.start()
          started = true
        }
        hasActivity = true
        hooks.tool(id, name, 'running')
        break
      }
      case 'session.tool.input.delta':
      case 'session.tool.input.ended': {
        retryAtMs = null
        const id = String(d.id ?? '')
        if (id) {
          activeTools.add(id)
          hasActivity = true
        }
        break
      }
      case 'session.tool.called': {
        retryAtMs = null
        const id = String(d.id ?? '')
        if (!id) break
        activeTools.add(id)
        if (!started) {
          hooks.start()
          started = true
        }
        hasActivity = true
        if (!toolStartTs.has(id)) toolStartTs.set(id, Date.now())
        hooks.tool(id, toolNames.get(id) ?? 'tool', 'running', previewOf(d.input))
        break
      }
      case 'session.tool.progress': {
        const id = String(d.id ?? '')
        const out = d.metadata && typeof d.metadata === 'object' ? (d.metadata as Record<string, unknown>) : {}
        const preview = typeof out.preview === 'string' ? out.preview : undefined
        if (id && preview) hooks.tool(id, toolNames.get(id) ?? 'tool', 'running', preview.slice(0, TOOL_PREVIEW_MAX))
        break
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const id = String(d.id ?? '')
        if (!id) break
        activeTools.delete(id)
        if (toolNames.get(id) === 'question') {
          for (const key of [...awaitingUser]) {
            if (!key.startsWith('form:')) continue
            awaitingUser.delete(key)
            hooks.questionResolved?.(key.slice('form:'.length))
          }
        }
        const dur = toolStartTs.get(id)
        hooks.tool(
          id,
          toolNames.get(id) ?? 'tool',
          e.type === 'session.tool.failed' ? 'failed' : 'done',
          undefined,
          dur ? (Date.now() - dur) / 1000 : undefined,
        )
        break
      }
      case 'session.retry.scheduled': {
        const at = typeof d.at === 'number' && Number.isFinite(d.at) ? d.at : Date.now() + 60_000
        retryAtMs = at
        hasActivity = true
        break
      }
      case 'session.compaction.started':
      case 'session.compaction.delta': {
        compacting = true
        hasActivity = true
        break
      }
      case 'session.compaction.ended':
      case 'session.compaction.failed': {
        compacting = false
        hasActivity = true
        break
      }
      case 'permission.asked': {
        const permId = String(d.id ?? '')
        if (permId) {
          awaitingUser.add(`perm:${permId}`)
          pendingPermissions.set(permId, {
            id: permId,
            action: String(d.action ?? ''),
            resources: Array.isArray(d.resources) ? d.resources.map(String) : [],
            ...(typeof d.message === 'string' && d.message ? { message: d.message } : {}),
          })
        }
        noteOcInteractiveChanged()
        hooks.permission({
          id: permId,
          action: String(d.action ?? ''),
          resources: Array.isArray(d.resources) ? d.resources.map(String) : [],
          message: typeof d.message === 'string' ? d.message : undefined,
        })
        break
      }
      case 'permission.replied': {
        const permId = String(d.requestID ?? d.id ?? '')
        if (permId) {
          awaitingUser.delete(`perm:${permId}`)
          pendingPermissions.delete(permId)
          hooks.permissionResolved?.(permId)
          const next = pendingPermissions.values().next().value as OcPermissionInfo | undefined
          if (next) hooks.permission(next)
        }
        noteOcInteractiveChanged()
        break
      }
      case 'form.created': {
        const form = parseOcForm(d.form)
        if (form) {
          awaitingUser.add(`form:${form.id}`)
          hasActivity = true
          hooks.question?.(form)
        }
        noteOcInteractiveChanged()
        break
      }
      case 'form.replied':
      case 'form.cancelled': {
        const fid = String(d.id ?? '')
        if (fid) {
          awaitingUser.delete(`form:${fid}`)
          hooks.questionResolved?.(fid)
        }
        noteOcInteractiveChanged()
        break
      }
      case 'session.execution.succeeded':
        turnDone = true
        break
      case 'session.execution.interrupted':
        turnDone = true
        if (errorMsg) failed = true
        break
      case 'session.execution.failed':
        turnDone = true
        failed = true
        errorMsg =
          typeof d.error === 'string'
            ? d.error
            : d.error !== null && d.error !== undefined
              ? JSON.stringify(d.error).slice(-160)
              : 'The turn failed'
        break
      case 'session.error':
        errorMsg = typeof d.error === 'string' ? d.error : errorMsg
        break
      case 'session.idle':
        if (hasActivity && !turnDone) {
          turnDone = true
          if (errorMsg) failed = true
        }
        break
      default:
        break
    }
    armSilence()
    armActivityCap()
    armInteractiveSync()
    if (turnDone) finishOnce()
  }

  let streamErr: unknown = null
  const openStreamLeg = (): { promise: Promise<'dropped'>; controller: AbortController } => {
    const controller = new AbortController()
    attemptController = controller
    streamErr = null
    const promise = new Promise<'dropped'>((resolve) => {
      ocStream(onEvent, controller.signal, () => armActivityCap())
        .then(() => resolve('dropped'))
        .catch((e: unknown) => {
          streamErr = e
          resolve('dropped')
        })
    })
    return { promise, controller }
  }

  const makeSilentLeg = () =>
    new Promise<'silent'>((resolve) => {
      resolveSilent = resolve
    })

  const syncTurnHistory = async (): Promise<string | undefined> => {
    try {
      const hist = mapOcHistory((await ocHistory(ocId)) ?? [])
      const last = findOcTurnAssistant(hist, opts.command?.text ?? text, turnStartedAtMs)
      if (!last) return undefined
      // History is authoritative after a disconnect, including ordered
      // reasoning/text segments and tools whose terminal event was missed.
      finalText = last.text
      hooks.replaceAnswer(last)
      for (const t of last.tools ?? []) hooks.tool(t.id, t.name, t.ok ? 'done' : 'failed')
      historySynced = true
      return undefined
    } catch (err) {
      return `OpenCode finished, but history sync failed: ${describeOcError(err)}`
    }
  }

  cancelPoll = setInterval(() => {
    if (isCancelled?.()) resolveSilent('silent')
  }, 500)

  let firstStream = openStreamLeg()

  try {
    turnStartedAtMs = Date.now()
    if (opts.command) {
      await ocRunCommand(ocId, opts.command.name, opts.command.text)
    } else {
      await ocPrompt(ocId, text, ocKnownDirs.get(ocId) ?? (await ocSessionDirectory()))
    }
  } catch (e) {
    finishOnce()
    throw e instanceof Error ? e : new Error(String(e))
  }
  if (!started) {
    hooks.start()
    started = true
  }
  armSilence()
  armActivityCap()
  void syncInteractive()

  // Keep re-attaching SSE whenever OpenCode confirms the session is still running
  // (long tool writes, reasoning pauses, transient mobile socket drops).
  let currentStream = firstStream
  while (!turnDone && !disposed) {
    const silentLeg = makeSilentLeg()
    const winner = await Promise.race([currentStream.promise, silentLeg])
    currentStream.controller.abort()
    if (!turnDone && (winner === 'dropped' || winner === 'silent')) needsHistorySync = true
    if (turnDone || isCancelled?.() || disposed) {
      if (isCancelled?.()) failed = false
      break
    }

    await syncInteractive()
    const activeMap = await ocActiveSessions().catch(() => null)
    const isActive = activeMap ? activeMap[ocId]?.type === 'running' : null
    const sessionInfo = isActive === true ? null : await ocGetSession(ocId).catch(() => null)

    const decision = decideOcDisconnectAction({
      cancelled: !!isCancelled?.(),
      turnDone,
      winner,
      hasActivity,
      lastSilenceLimitMs,
      pendingFormCount: awaitingUser.size,
      sessionActive: isActive,
      sessionOutcome: sessionInfo?.outcome,
      sessionIdle: sessionInfo?.time?.idle != null,
      rebindCount,
      existingError: errorMsg,
      streamErrorText: streamErr ? describeOcError(streamErr) : undefined,
    })

    if (decision.kind === 'reconnect') {
      const delayMs = ocReconnectDelayMs(rebindCount)
      if (decision.countRebind) rebindCount++
      log('info', 'opencode', `re-attaching SSE for ${ocId} (${decision.reason})`)
      armSilence()
      armActivityCap()
      await new Promise((r) => setTimeout(r, delayMs))
      if (turnDone || disposed || isCancelled?.()) break
      currentStream = openStreamLeg()
      continue
    }

    if (decision.kind === 'complete') {
      const historySyncError = decision.syncHistory ? await syncTurnHistory() : undefined
      turnDone = true
      failed = decision.failed || !!historySyncError
      errorMsg = historySyncError ?? decision.errorMsg ?? errorMsg
      break
    }

    failed = true
    errorMsg = decision.message
    break
  }

  if (turnDone && needsHistorySync && !historySynced && !isCancelled?.()) {
    const historySyncError = await syncTurnHistory()
    if (historySyncError) {
      failed = true
      errorMsg = historySyncError
    }
  }

  finishOnce()
  if (!turnDone && isCancelled?.()) {
    hooks.complete(finalText, false)
    return
  }
  hooks.complete(finalText, failed, failed ? errorMsg : undefined)
}

// ── history hydration ────────────────────────────────────────────────────────

// The pure mapper lives in ./ocHistory (no RN imports) so the script suite can
// test it; re-exported here for chat.ts and the drawer's existing imports.
export { mapOcHistory, type OcHistoryRow, type OcHistorySegment } from './ocHistory'

export async function loadOcHistory(mapKey: string): Promise<OcHistoryRow[] | null> {
  const ocId = await ocSessionFor(mapKey)
  if (!ocId) return null
  try {
    const raw = await ocHistory(ocId)
    return mapOcHistory(raw ?? [])
  } catch (e) {
    log('warn', 'opencode', `history load failed: ${e instanceof Error ? e.message : String(e)}`)
    return null
  }
}
