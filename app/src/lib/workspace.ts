/**
 * Workspace identity + projects (UI-1).
 *
 * Identity is the drawer's Sessions | Bots switch: a UI mode over the SAME
 * gateway, persisted locally so a kill/reopen lands on the surface the user
 * left. Bots are profiles, not a second chat store.
 *
 * Projects are REAL gateway state (`projects.*`, the same tree the desktop
 * client reads). `active_id == null` is the default bucket — the node the
 * server calls "Home" and the UI calls Personal. A synthetic id is never
 * invented for it (the gateway treats an unknown id as a project lookup
 * failure, and `projects.set_active { id: null }` is the only honest way to
 * say "default").
 *
 * `refreshProjects` is offline-safe by contract: a failed fetch keeps the last
 * tree, because the drawer must stay usable on a dead link. The error atom is
 * only populated when there is nothing cached to show (a stale list plus a
 * red banner is noise).
 */
import { atom } from 'nanostores'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { log } from './log'
import { rpc, isConnected } from './gateway'
import { tr } from './strings'
import { isDetachedSession, pickProjectCwd } from './projectScope'
import { forgetDetachedProjectOverlays, registerDetachedSessionIdsReset, registerDetachedSessionIdsSource } from './sessionList'
import { thinkerAtom } from './thinker'

// ── Identity ────────────────────────────────────────────────────────────────

export type Identity = 'sessions' | 'bots'

const IDENTITY_KEY = 'hermes.workspace.identity.v1'

export const identityAtom = atom<Identity>('sessions')

let identityLoaded = false

/** Restore the persisted identity once at startup (idempotent, cheap). */
export async function loadIdentity(): Promise<void> {
  if (identityLoaded) return
  identityLoaded = true
  try {
    const saved = await AsyncStorage.getItem(IDENTITY_KEY)
    if (saved === 'sessions' || saved === 'bots') identityAtom.set(saved)
  } catch {
    // Storage failure keeps the default surface; harmless.
  }
}

/** Switch surface and persist it. */
export async function setIdentity(i: Identity): Promise<void> {
  identityAtom.set(i)
  try {
    await AsyncStorage.setItem(IDENTITY_KEY, i)
  } catch {
    // Apply anyway for this run.
  }
}

// ── Projects ────────────────────────────────────────────────────────────────

/** One drawer project row — the flat shape the sidebar renders. */
export interface ProjectRow {
  id: string
  name: string
  color?: string | null
  icon?: string | null
  isNoProject?: boolean
  sessionCount: number
  primaryPath?: string | null
}

/** `projects.tree` node (only the fields this client reads). */
interface ProjectTreeNode {
  id?: string
  label?: string
  path?: string | null
  color?: string | null
  icon?: string | null
  isAuto?: boolean
  isNoProject?: boolean
  sessionCount?: number
  lastActive?: number
  /** Every session id the server claims for this project (not just previews). */
  sessionIds?: string[]
  repos?: Array<{ path?: string | null }>
}

interface ProjectsTreeResult {
  projects?: ProjectTreeNode[]
  active_id?: string | null
  /**
   * Legacy server-persisted detach ids from older app versions. Both
   * projects.tree and projects.project_sessions carry this top-level field;
   * current project deletion removes chats instead of adding markers.
   */
  detachedSessionIds?: unknown
}

export const projectsAtom = atom<ProjectRow[]>([])
/** `null` = the default/Personal bucket — not an id. */
export const activeProjectIdAtom = atom<string | null>(null)
/**
 * Per-project session ids, straight from each node's `sessionIds` (every row
 * the server claims for it, not just the preview window). The drawer's project
 * filter needs this because `session.list` rows carry neither `cwd` nor
 * `project_id` on the current gateway — without it the filter could only ever
 * fall back to "don't hide anything".
 */
export const projectSessionIdsAtom = atom<Record<string, string[]>>({})
/**
 * Legacy server-persisted chats explicitly detached from a deleted project. These
 * are unclassified (Personal / All-projects) NO MATTER what stale row
 * metadata, owner-index entries or cwd spellings still claim them. Only the
 * server's next tree response — e.g. after an explicit workspace move clears
 * the marker — can remove an id from this set.
 */
const NO_DETACHED_IDS: ReadonlySet<string> = new Set<string>()
export const detachedSessionIdsAtom = atom<ReadonlySet<string>>(NO_DETACHED_IDS)
// One source of truth for the session-list loader's stale-overlay cleanup
// and for backend re-scope resets (sessionList.resetSessionList).
registerDetachedSessionIdsSource(() => detachedSessionIdsAtom.get())
registerDetachedSessionIdsReset(() => detachedSessionIdsAtom.set(NO_DETACHED_IDS))

let deletedSessionCleanup: (ids: string[]) => Promise<boolean | void> = async (ids) => {
  const [{ forgetStoredSessions }, { forgetChatMarks }] = await Promise.all([
    import('./chat'),
    import('./chatListState'),
  ])
  const activeDeleted = await forgetStoredSessions(ids)
  for (const sid of ids) forgetChatMarks(sid)
  return activeDeleted
}

/** Test seam for the gateway-backed project deletion side effects. */
export function _useDeletedSessionCleanupForTests(cleanup: ((ids: string[]) => Promise<boolean | void>) | null): void {
  deletedSessionCleanup = cleanup ?? (async (ids) => {
    const [{ forgetStoredSessions }, { forgetChatMarks }] = await Promise.all([
      import('./chat'),
      import('./chatListState'),
    ])
    const activeDeleted = await forgetStoredSessions(ids)
    for (const sid of ids) forgetChatMarks(sid)
    return activeDeleted
  })
}

/**
 * Normalize the shared Slice-A field from either projects.tree or
 * projects.project_sessions. Missing/malformed means "no markers" — an
 * older gateway cannot invent detachments.
 */
export function readDetachedSessionIds(result: { detachedSessionIds?: unknown } | null | undefined): ReadonlySet<string> {
  const raw = result?.detachedSessionIds
  if (!Array.isArray(raw)) return NO_DETACHED_IDS
  const out = new Set<string>()
  for (const id of raw) {
    if (typeof id === 'string' && id.trim()) out.add(id.trim())
  }
  return out
}

/** Consume a server tree response: publish the markers and drop stale local
 *  association overlays for those chats (never their history or their cwd). */
function applyDetachedSessionIds(ids: ReadonlySet<string>): void {
  detachedSessionIdsAtom.set(ids)
  forgetDetachedProjectOverlays(ids)
}

const OC_PROJECTS_KEY = 'hermes.oc.projects.v1'
let ocProjectsLoaded = false

/** Restore locally persisted OpenCode projects (the Hermes projects.tree
 *  gateway is intentionally not booted in OpenCode mode). */
export async function loadLocalOcProjects(force = false): Promise<void> {
  if (ocProjectsLoaded && !force) return
  ocProjectsLoaded = true
  try {
    const raw = await AsyncStorage.getItem(OC_PROJECTS_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as {
      projects?: ProjectRow[]
      activeId?: string | null
      sessionIds?: Record<string, string[]>
    } | null
    if (!parsed || !Array.isArray(parsed.projects)) return
    if (projectsAtom.get().length === 0 && parsed.projects.length) {
      projectsAtom.set(parsed.projects.filter((p) => p && typeof p.id === 'string'))
    }
    if (parsed.sessionIds && typeof parsed.sessionIds === 'object' && Object.keys(projectSessionIdsAtom.get()).length === 0) {
      projectSessionIdsAtom.set(parsed.sessionIds)
    }
    if (activeProjectIdAtom.get() === null && typeof parsed.activeId === 'string') {
      activeProjectIdAtom.set(parsed.activeId)
    }
  } catch (err) {
    log('info', 'projects', `local OpenCode projects read failed: ${String(err)}`)
  }
}

function persistLocalOcProjects(): void {
  try {
    void AsyncStorage.setItem(
      OC_PROJECTS_KEY,
      JSON.stringify({
        projects: projectsAtom.get(),
        sessionIds: projectSessionIdsAtom.get(),
        activeId: activeProjectIdAtom.get(),
      }),
    ).catch(() => {})
  } catch {}
}

function localOcProjects(): boolean {
  return thinkerAtom.get() === 'opencode' && !isConnected.get()
}

function newLocalProjectId(): string {
  return `ocproj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

/** Non-null only when a fetch failed and nothing is cached to fall back to. */
export const projectsErrorAtom = atom<string | null>(null)
export const projectsLoadingAtom = atom(false)

function toProjectRow(n: ProjectTreeNode): ProjectRow | null {
  const id = typeof n.id === 'string' ? n.id.trim() : ''
  if (!id) return null
  const label = typeof n.label === 'string' ? n.label.trim() : ''
  const repoPath = Array.isArray(n.repos) ? n.repos.find((r) => !!r?.path)?.path : null
  return {
    id,
    name: label || id,
    color: n.color ?? null,
    icon: n.icon ?? null,
    isNoProject: !!n.isNoProject,
    sessionCount: typeof n.sessionCount === 'number' && Number.isFinite(n.sessionCount) ? n.sessionCount : 0,
    primaryPath: n.path ?? repoPath ?? null,
  }
}

/**
 * The tree's `active_id` occasionally names the Home bucket explicitly (some
 * flows set_active its synthetic id) — normalized to `null`, which is the only
 * spelling `projects.set_active` and this client agree on. An id the tree no
 * longer carries (archived elsewhere) is also `null`: keeping it would select
 * nothing and filter every row away.
 */
function normalizeActiveId(raw: string | null | undefined, rows: ProjectRow[]): string | null {
  const id = typeof raw === 'string' && raw.trim() ? raw.trim() : null
  if (!id) return null
  if (rows.some((r) => r.id === id && r.isNoProject)) return null
  if (rows.length && !rows.some((r) => r.id === id)) return null
  return id
}

let inflight: Promise<void> | null = null
let activeIdGen = 0

/**
 * Re-read the project tree. Never throws: offline keeps the last rows. Callers
 * fire-and-forget (`void refreshProjects()`) on drawer open / reconnect.
 * Pass `{ force: true }` after mutations so an already-in-flight pre-mutation
 * fetch never returns stale data.
 */
export function refreshProjects(opts?: { force?: boolean }): Promise<void> {
  // OpenCode thinker works without the Hermes gateway (the native runtime
  // intentionally skips booting it). Projects come from the persisted snapshot;
  // never fire a projects.tree RPC that can only fail "Not connected".
  if (thinkerAtom.get() === 'opencode' && !isConnected.get()) {
    projectsLoadingAtom.set(false)
    // Clear any stale error left by an offline/boot-time fetch before the
    // thinker atom resolved to OpenCode — the local snapshot is not a failed
    // Hermes tree load and must never paint the red retry banner.
    projectsErrorAtom.set(null)
    return Promise.resolve()
  }
  if (inflight && !opts?.force) return inflight
  const waitPrev = opts?.force && inflight ? inflight.catch(() => {}) : Promise.resolve()
  projectsLoadingAtom.set(true)
  const run = waitPrev.then(async () => {
    const genAtStart = activeIdGen
    try {
      const res = await rpc<ProjectsTreeResult>('projects.tree', {})
      const nodes = Array.isArray(res?.projects) ? res.projects : []
      const rows = nodes.map(toProjectRow).filter((r): r is ProjectRow => r != null)
      const ids: Record<string, string[]> = {}
      for (const n of nodes) {
        if (typeof n?.id !== 'string' || !Array.isArray(n.sessionIds)) continue
        ids[n.id] = n.sessionIds.filter((s): s is string => typeof s === 'string')
      }
      projectsAtom.set(rows)
      projectSessionIdsAtom.set(ids)
      // Detachments are authoritative and beat every other association rule.
      // Consuming them here also clears optimistic project_id overlays that a
      // just-created chat may still carry after its project was deleted.
      applyDetachedSessionIds(readDetachedSessionIds(res))
      // Do not clobber a newer local selection/create made while the RPC was in flight.
      if (genAtStart === activeIdGen) {
        if (res?.active_id !== undefined) {
          activeProjectIdAtom.set(normalizeActiveId(res.active_id, rows))
        } else {
          activeProjectIdAtom.set(normalizeActiveId(activeProjectIdAtom.get(), rows))
        }
      }
      projectsErrorAtom.set(null)
    } catch (err) {
      const msg = err instanceof Error ? err.message : tr('project.error.load')
      log('info', 'projects', `projects.tree failed: ${msg}`)
      // Offline-safe: the last tree stays. Only complain when the drawer would
      // otherwise render an empty section with no explanation.
      if (!projectsAtom.get().length) projectsErrorAtom.set(msg)
    } finally {
      projectsLoadingAtom.set(false)
      if (inflight === run) inflight = null
    }
  })
  inflight = run
  return run
}

// ── Boot grace ──────────────────────────────────────────────────────────────
// `everConnected` flips true the INSTANT the socket opens, but the gateway's
// request side can still be settling for a beat — so the first `projects.tree`
// of a run can fail once and paint the red tap-to-retry notice until a later
// refresh happens to succeed (the on-device "failed to load" flash at boot).
// Anchor the first connect of this run; a load that fails inside the grace
// window is retried quietly instead of surfacing. Pure Date/setTimeout only —
// this module is imported by a plain-Node suite (no React Native imports).
export const BOOT_GRACE_MS = 10_000
const BOOT_GRACE_RETRIES = 3
const BOOT_GRACE_RETRY_MS = 1_800

let firstConnectAtMs: number | null = null
let bootClock: () => number = () => Date.now()
/** Scripts inject a fake clock here; real apps never call this. */
export function _useBootGraceClockForTests(now: (() => number) | null): void {
  bootClock = now ?? (() => Date.now())
}
/** Drop the per-run anchor (tests); the app has one boot per process. */
export function _resetBootGraceForTests(): void {
  firstConnectAtMs = null
}

/** Anchor the first connect of this run. Idempotent — the earliest wins. */
export function markFirstConnect(): void {
  if (firstConnectAtMs == null) firstConnectAtMs = bootClock()
}

/** True while a load failing because the agent just came up should be retried
 *  rather than surfaced. No connect yet → no anchor → no grace. */
export function inBootGrace(): boolean {
  return firstConnectAtMs != null && bootClock() - firstConnectAtMs <= BOOT_GRACE_MS
}

/**
 * Boot-grace project load: after the first connect of this run, retry a
 * `projects.tree` that fails (up to {@link BOOT_GRACE_RETRIES} times, ~1.8s
 * apart) while inside the grace window, so the red retry notice never flashes
 * while the gateway comes up. Returns true once a load lands without error;
 * false once the retry budget is spent (the caller then lets the normal red
 * notice show). Outside the grace window it is just one ordinary refresh.
 *
 * Non-forced on purpose: the first attempt shares the concurrent drawer load's
 * `inflight`, and a settled failure clears `inflight`, so each retry is a fresh
 * fetch without an extra pre-mutation wait.
 */
export async function refreshProjectsWithBootGrace(): Promise<boolean> {
  const loaded = () => projectsErrorAtom.get() == null
  if (!inBootGrace()) {
    await refreshProjects()
    return loaded()
  }
  for (let retry = 0; retry <= BOOT_GRACE_RETRIES; retry++) {
    if (retry > 0) {
      await new Promise<void>((r) => setTimeout(r, BOOT_GRACE_RETRY_MS))
      // The grace can lapse mid-loop (slow RPCs) — stop and let the caller
      // surface the real failure instead of retrying past the window.
      if (!inBootGrace()) break
    }
    await refreshProjects()
    if (loaded()) return true
  }
  return loaded()
}

/**
 * Select a project (`null` = Personal). Optimistic so the drawer highlight
 * follows the tap, with a rollback if the gateway refuses — a selection that
 * silently snapped back later would look like a lost tap.
 */
export async function setActiveProject(id: string | null): Promise<void> {
  const prev = activeProjectIdAtom.get()
  if (prev === id) return
  const gen = ++activeIdGen
  activeProjectIdAtom.set(id)
  // OpenCode mode without a live gateway: the selection is app-local (the
  // Hermes projects.set_active RPC is unavailable while Hermes is not booted);
  // persist via listCaches. If a gateway is connected (Moch -> OpenCode switch),
  // keep the real server selection RPC.
  if (localOcProjects()) {
    persistLocalOcProjects()
    return
  }
  try {
    await rpc('projects.set_active', { id })
  } catch (err) {
    if (activeIdGen === gen) activeProjectIdAtom.set(prev)
    const msg = err instanceof Error ? err.message : tr('project.error.select')
    log('warn', 'projects', `projects.set_active failed: ${msg}`)
  }
}

/** The effective project for a new chat: selected, else null (= Personal). */
export function newChatProjectId(): string | null {
  return activeProjectIdAtom.get()
}

/**
 * The selected project's folder, re-reading the tree once when the cached row
 * has no path. The embedded gateway heals folderless/invalid projects on
 * `projects.tree`; doing that here means a session can never silently fall
 * back to the workspace just because the drawer cached a pre-heal row.
 */
export async function ensureActiveProjectCwd(): Promise<string | undefined> {
  const id = activeProjectIdAtom.get()
  if (!id) return undefined
  const current = () =>
    pickProjectCwd(
      projectsAtom.get().map((p) => ({ id: p.id, path: p.primaryPath, isNoProject: p.isNoProject })),
      activeProjectIdAtom.get(),
    )
  const cached = current()
  if (cached) return cached
  if (thinkerAtom.get() === 'opencode' && !isConnected.get()) return cached
  await refreshProjects({ force: true })
  return current()
}

/** Longest folder prefix wins; no path metadata means "no project". */
export function projectForCwd(cwd: string): ProjectRow | undefined {
  const path = normalizePath(cwd)
  if (!path) return undefined
  let best: ProjectRow | undefined
  let bestLen = -1
  for (const p of projectsAtom.get()) {
    if (p.isNoProject) continue
    const base = normalizePath(p.primaryPath)
    if (!base) continue
    // Prefix match on a whole path segment, so /work/app never claims /work/apple.
    if (path !== base && !path.startsWith(base === '/' ? '/' : `${base}/`)) continue
    if (base.length > bestLen) {
      best = p
      bestLen = base.length
    }
  }
  return best
}

/**
 * Reverse index of `projects.tree`'s membership map: session id → project id.
 * Built once per tree so a filter over the session list stays O(rows).
 */
export function buildSessionOwnerIndex(ids: Record<string, string[]>): Map<string, string> {
  const out = new Map<string, string>()
  for (const [pid, list] of Object.entries(ids)) {
    for (const sid of list) out.set(sid, pid)
  }
  return out
}

/**
 * The project a stored session belongs to, per the last `projects.tree`:
 * id membership when the row carries `project_id`, else the server's
 * `sessionIds` claim (pass the index to avoid rebuilding it per row), else
 * the folder map on `cwd`.
 *
 * Return contract: a project id, `null` when the server explicitly claims the
 * row for the default (Personal) bucket, `undefined` when nothing classifies
 * it — callers must NOT treat `undefined` as "belongs to no project".
 */
export function projectIdForSession(
  row: { id?: string; cwd?: string; project_id?: string },
  ownerIndex?: Map<string, string>,
  detached?: ReadonlySet<string>,
): string | null | undefined {
  const id = typeof row.id === 'string' ? row.id : ''
  // Slice A first: an explicitly detached chat is unclassified even when a
  // stale optimistic project_id, the server's owner index or a cwd prefix
  // still claims it. null = the explicit no-project (Personal/All) bucket.
  if (isDetachedSession(id, detached ?? detachedSessionIdsAtom.get())) return null
  if (row.project_id) return row.project_id
  if (id) {
    const index = ownerIndex ?? buildSessionOwnerIndex(projectSessionIdsAtom.get())
    const pid = index.get(id)
    if (pid) {
      const p = projectsAtom.get().find((r) => r.id === pid)
      return p?.isNoProject ? null : pid
    }
  }
  if (row.cwd) return projectForCwd(row.cwd)?.id
  return undefined
}

function normalizePath(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  let p = raw.trim().replace(/\\/g, '/')
  if (!p) return ''
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
  return p
}

// ── Inbox nav row (contract merge point) ────────────────────────────────────
// Slice C owns the Inbox body; the drawer row lives here so both slices agree
// on one definition and ScreenShell just spreads it into `topNav`.
export interface InboxNavItem {
  key: 'inbox'
  label: string
  icon: 'mail-unread-outline'
  badge?: number
}

/** The drawer's Inbox row. Badge only when something actually needs you. */
export function inboxNavItem(count: number): InboxNavItem {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  return {
    key: 'inbox',
    label: tr('sidebar.inbox'),
    icon: 'mail-unread-outline',
    ...(n > 0 ? { badge: n } : {}),
  }
}

// ── Project mutations (the drawer's project sheet) ──────────────────────────
// Each throws on failure so the dialog can render the reason (Alert.alert is a
// web no-op) and refreshes the tree on success so the counts stay honest.

export async function createProject(name: string, folder?: string): Promise<void> {
  const clean = name.trim()
  if (!clean) throw new Error(tr('project.error.nameRequired'))
  const path = folder?.trim()
  if (localOcProjects()) {
    const row: ProjectRow = {
      id: newLocalProjectId(),
      name: clean,
      color: null,
      icon: null,
      isNoProject: false,
      sessionCount: 0,
      primaryPath: path || null,
    }
    projectsAtom.set([...projectsAtom.get(), row])
    ++activeIdGen
    activeProjectIdAtom.set(row.id)
    persistLocalOcProjects()
    return
  }
  const res = await rpc<{ project?: { id?: string; name?: string; primary_path?: string | null; color?: string | null; icon?: string | null; folders?: Array<{ path?: string | null }> } }>('projects.create', {
    name: clean,
    ...(path ? { folders: [path] } : {}),
    use: true,
  })
  const created = res?.project
  if (created?.id) {
    const primaryPath = created.primary_path ?? created.folders?.[0]?.path ?? null
    const row: ProjectRow = {
      id: created.id,
      name: created.name?.trim() || clean,
      color: created.color ?? null,
      icon: created.icon ?? null,
      isNoProject: false,
      sessionCount: 0,
      primaryPath,
    }
    const existing = projectsAtom.get()
    if (!existing.some((p) => p.id === row.id)) {
      projectsAtom.set([...existing, row])
    }
    ++activeIdGen
    activeProjectIdAtom.set(created.id)
  }
  await refreshProjects({ force: true })
}

export async function renameProject(id: string, name: string): Promise<void> {
  const clean = name.trim()
  if (!clean) throw new Error(tr('project.error.nameRequired'))
  if (localOcProjects()) {
    projectsAtom.set(projectsAtom.get().map((p) => (p.id === id ? { ...p, name: clean } : p)))
    persistLocalOcProjects()
    return
  }
  await rpc('projects.update', { id, name: clean })
  await refreshProjects({ force: true })
}

export async function archiveProject(id: string, restore = false): Promise<void> {
  if (localOcProjects()) {
    if (restore) return
    if (activeProjectIdAtom.get() === id) await setActiveProject(null)
    projectsAtom.set(projectsAtom.get().filter((p) => p.id !== id))
    const ids = { ...projectSessionIdsAtom.get() }
    delete ids[id]
    projectSessionIdsAtom.set(ids)
    persistLocalOcProjects()
    return
  }
  // An archived project must not stay selected — the server drops it from the
  // tree, and a dangling active id would filter every chat row away.
  if (activeProjectIdAtom.get() === id) await setActiveProject(null)
  await rpc('projects.archive', restore ? { id, restore: true } : { id })
  await refreshProjects({ force: true })
}

export async function deleteProject(id: string): Promise<void> {
  if (localOcProjects()) {
    if (activeProjectIdAtom.get() === id) await setActiveProject(null)
    // Drop local project membership overlays; OpenCode chats remain available
    // under Personal (their cwd can still classify them if it matches).
    const ids = { ...projectSessionIdsAtom.get() }
    delete ids[id]
    projectSessionIdsAtom.set(ids)
    projectsAtom.set(projectsAtom.get().filter((p) => p.id !== id))
    persistLocalOcProjects()
    return
  }
  const res = await rpc<{ deletedSessionIds?: unknown }>('projects.delete', { id })
  const deletedIds = Array.isArray(res?.deletedSessionIds)
    ? res.deletedSessionIds.filter((sid): sid is string => typeof sid === 'string')
    : []
  let activeWasDeleted = false
  if (deletedIds.length) {
    // Keep the module graph acyclic at startup (chat imports workspace), but
    // purge local transcripts/drafts before replacing a deleted active chat.
    try {
      activeWasDeleted = (await deletedSessionCleanup(deletedIds)) === true
    } catch (err) {
      log('warn', 'projects', `local chat cleanup after project delete failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  // Only clear selection after the destructive RPC succeeded. Otherwise a
  // failed delete would silently switch the user's current project.
  if (activeProjectIdAtom.get() === id) await setActiveProject(null)
  if (activeWasDeleted) {
    try {
      const { newChat } = await import('./chat')
      await newChat()
    } catch (err) {
      log('warn', 'projects', `could not open a Home draft after project delete: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  await refreshProjects({ force: true })
}

/**
 * Ready-made `Promise<errorMessage | null>` wrappers for the drawer's project
 * sheet — the same shape as the chat actions in ScreenShell, because
 * `Alert.alert` is a silent no-op on web: the dialog renders the message.
 */
export const projectActions = {
  create: async (name: string, folder?: string): Promise<string | null> => {
    try {
      await createProject(name, folder)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : tr('project.error.create')
    }
  },
  rename: async (id: string, name: string): Promise<string | null> => {
    try {
      await renameProject(id, name)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : tr('project.error.rename')
    }
  },
  archive: async (id: string): Promise<string | null> => {
    try {
      await archiveProject(id)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : tr('project.error.archive')
    }
  },
  remove: async (id: string): Promise<string | null> => {
    try {
      await deleteProject(id)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : tr('project.error.delete')
    }
  },
}
