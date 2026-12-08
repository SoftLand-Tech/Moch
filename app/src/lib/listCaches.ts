/**
 * Disk snapshot of the two list stores the first frame of the app needs.
 *
 * The app opens BEFORE the agent runtime finishes booting (see the root
 * layout's boot banner). `projectsAtom` and `sessionRows` are in-memory
 * only, so a cold open used to land on an empty Projects tab with no chat
 * rows in the drawer until the gateway answered — a dead end with nothing to
 * tap. This module keeps the last successfully fetched copy of both on disk
 * (stale-while-revalidate) and hydrates them at boot, so the home screen and
 * the drawer are populated on the first frame and the live fetch corrects
 * them a few seconds later.
 *
 * Scoped to the backend that minted the ids: the snapshot records the
 * backend-identity fingerprint (backendIdentity.ts owns the value; it is
 * only READ here). A snapshot from another backend is discarded on load —
 * the same discipline every storedId-keyed cache follows.
 *
 * RN-only on purpose (AsyncStorage): it is imported from the root layout
 * alone, so the plain-node list suites never load it.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import { log } from './log'
import {
  activeProjectIdAtom,
  detachedSessionIdsAtom,
  projectSessionIdsAtom,
  projectsAtom,
  type ProjectRow,
} from './workspace'
import { sessionRows, type SessionRow } from './sessionList'
import { BACKEND_IDENTITY_KEY } from './backendIdentity'

const KEY = 'hermes.listCaches.v1'

interface Snapshot {
  /** Backend fingerprint the lists belong to; null = written before any sync. */
  identity: string | null
  projects: ProjectRow[]
  sessionIds: Record<string, string[]>
  activeId: string | null
  detached: string[]
  rows: SessionRow[]
  savedAt: number
}

/** Writes coalesce: a refresh can land several atom sets in one tick. */
const SAVE_DEBOUNCE_MS = 400
/** Guard against an absurd list starving AsyncStorage's small default DB. */
const MAX_BYTES = 1_500_000

let saveTimer: ReturnType<typeof setTimeout> | null = null
let primed = false

function currentIdentity(): Promise<string | null> {
  return AsyncStorage.getItem(BACKEND_IDENTITY_KEY).catch(() => null)
}

function snapshot(): Snapshot | null {
  try {
    return {
      identity: null,
      projects: projectsAtom.get(),
      sessionIds: projectSessionIdsAtom.get(),
      activeId: activeProjectIdAtom.get(),
      detached: [...detachedSessionIdsAtom.get()],
      rows: sessionRows.get(),
      savedAt: Date.now(),
    }
  } catch {
    return null
  }
}

async function saveNow(): Promise<void> {
  const snap = snapshot()
  if (!snap) return
  try {
    snap.identity = await currentIdentity()
    const text = JSON.stringify(snap)
    if (text.length > MAX_BYTES) {
      log('info', 'listCaches', `snapshot too large to keep (${text.length} bytes) — skipped`)
      return
    }
    await AsyncStorage.setItem(KEY, text)
  } catch (err) {
    // Best effort: a failed write only costs the next cold open its head start.
    log('info', 'listCaches', `snapshot write failed: ${String(err)}`)
  }
}

function scheduleSave(): void {
  if (!primed) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void saveNow()
  }, SAVE_DEBOUNCE_MS)
}

/**
 * Hydrate the list stores from the last snapshot, then keep the snapshot in
 * sync with the live stores. Never throws; call once at boot, before the
 * gateway dial — a slow or missing snapshot must not delay the connect.
 */
export async function initListCaches(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Snapshot> | null
      const identity = await currentIdentity()
      const sameBackend = !!parsed && parsed.identity === identity && identity !== null
      if (sameBackend && Array.isArray(parsed.projects) && Array.isArray(parsed.rows)) {
        // Only fill EMPTY stores: a live fetch that already landed wins.
        if (projectsAtom.get().length === 0 && parsed.projects.length) {
          projectsAtom.set(parsed.projects)
          if (parsed.sessionIds && typeof parsed.sessionIds === 'object') {
            projectSessionIdsAtom.set(parsed.sessionIds)
          }
        }
        if (Array.isArray(parsed.detached) && parsed.detached.length) {
          detachedSessionIdsAtom.set(new Set(parsed.detached.filter((x): x is string => typeof x === 'string')))
        }
        // The last selected project is worth restoring: the server's
        // active_id takes over again on the next tree refresh.
        if (activeProjectIdAtom.get() === null && typeof parsed.activeId === 'string') {
          activeProjectIdAtom.set(parsed.activeId)
        }
        if (sessionRows.get().length === 0 && parsed.rows.length) {
          sessionRows.set(parsed.rows.filter((r) => !!r && typeof r.id === 'string'))
        }
      } else if (parsed && !sameBackend) {
        // Another backend's ids — drop it rather than show foreign rows once.
        void AsyncStorage.removeItem(KEY).catch(() => {})
      }
    }
  } catch (err) {
    log('info', 'listCaches', `snapshot read failed: ${String(err)}`)
  } finally {
    // Subscribe only AFTER the hydrate attempt, so the boot's empty stores
    // can never overwrite a good snapshot before it has been read.
    primed = true
    projectsAtom.subscribe(scheduleSave)
    projectSessionIdsAtom.subscribe(scheduleSave)
    activeProjectIdAtom.subscribe(scheduleSave)
    detachedSessionIdsAtom.subscribe(scheduleSave)
    sessionRows.subscribe(scheduleSave)
  }
}
