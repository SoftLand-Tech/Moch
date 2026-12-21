import React, { useCallback, useMemo, useRef, useState } from 'react'
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  Animated,
  InteractionManager,
  Keyboard,
  PanResponder,
  useWindowDimensions,
} from 'react-native'
import type { GestureResponderEvent, PanResponderGestureState } from 'react-native'
import { Icon } from './Icon'
import { HeaderButton, SubBar, TopBar, Txt } from './ui'
import { ThemeDraftBar } from './ThemeDraftBar'
import { ThemeBackdrop } from './ThemeBackdrop'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useStore } from '@nanostores/react'
import {
  Sidebar,
  captureProgress,
  clamp01,
  drawerPanelWidth,
  settleTo,
  EDGE_CLAIM,
  DOMINANCE,
  FLICK,
  CANCEL_MS,
  type NavItem,
  type RecentChat,
} from './Sidebar'
import { C, useStyles } from '../lib/theme'
import { runningAutomationCount, refreshRunningAutomations } from '../lib/automationsState'
import { attentionById, rowStatus } from '../lib/attention'
import { isConnected as isConnectedAtom, connectionState, retryNow, rpc } from '../lib/gateway'
import {
  activeProjectIdAtom,
  buildSessionOwnerIndex,
  detachedSessionIdsAtom,
  inboxNavItem,
  projectIdForSession,
  projectSessionIdsAtom,
  projectsAtom,
  refreshProjects,
  setActiveProject,
} from '../lib/workspace'
import { tr, localeAtom, useDir } from '../lib/strings'
import { thinkerAtom } from '../lib/thinker'
import {
  activeStoredId,
  busyStoredKey,
  pendingCount,
  pendingStoredIds,
  forgetSession,
  isServerOnlySession,
  isSessionNotFound,
  newChat,
  patchSession,
  resumeShared,
  switchToSession,
  sessionsById,
  sessionsSummaryKey,
} from '../lib/chat'
import { loadCatalog } from '../lib/slash'
import { isBotSessionRow, loadLastActive, loadSessions, lastActiveByStoredId, lastActiveFor, patchRowTitle, refreshRunningSessions, sessionRows, toMs } from '../lib/sessionList'
import { forgetChatMarks, loadChatMarks, toggleArchive, togglePin } from '../lib/chatListState'
import { inboxCount } from '../lib/inbox'
import { showAlert } from './AlertDialog'

export type ScreenShellMode = 'bar' | 'top' | 'flat'

/**
 * The screen shell: the kit chrome for every screen, plus the slide-in
 * sidebar and the swipe-anywhere gesture that opens it.
 *
 * Three chrome modes (`mode`, SPEC-NEXT §5):
 *   - `bar` (default): the kit `SubBar` — back arrow (when the router can go
 *     back or `onBack` is supplied), centred title, and the caller's right
 *     cluster. Inbox, Fleet, Crew, Automations, Models, Skills, Connectors,
 *     Settings and Bot detail.
 *   - `top`: the kit `TopBar` — logo, wordmark and the caller's right
 *     cluster, no title. The Projects home.
 *   - `flat`: no bar; the child draws its own floating controls. Chat,
 *     Terminal and Browser.
 *
 * The sidebar, its edge swipe, the connection dot, the search entry point and
 * every drawer affordance are unchanged across modes; only the bar differs.
 */
/**
 * The shell's drawer opener, for screens that render their own floating
 * controls instead of the header's menu button (`mode="flat"`).
 * Returns null outside a shell.
 */
export const ScreenShellContext = React.createContext<{
  openDrawer: () => void
  /** True while the drawer is open — surfaces cancel deferred IME work. */
  drawerOpen: boolean
} | null>(null)
export function useScreenShell() {
  return React.useContext(ScreenShellContext)
}

export function ScreenShell({
  title,
  children,
  right,
  onSearch,
  mode = 'bar',
  onBack,
}: {
  title?: string
  children: React.ReactNode
  right?: React.ReactNode
  /** Retained for call-site compatibility; the wordmark lives in `TopBar`. */
  showBrand?: boolean
  onSearch?: () => void
  mode?: ScreenShellMode
  onBack?: () => void
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  const [open, setOpen] = useState(false)
  const router = useRouter()
  const insets = useSafeAreaInsets()
  // Opening the drawer abandons any IME that is already up (chat composer,
  // terminal, etc.). Keyboard.dismiss() blurs the focused input, so focus
  // leaves the composer instead of lingering behind the scrim; closing the
  // drawer dismisses the sidebar's own search/underlying keyboard too. Every
  // open/close path routes through these two callbacks.
  const openDrawer = useCallback(() => {
    Keyboard.dismiss()
    setOpen(true)
  }, [])
  const closeDrawer = useCallback(() => {
    Keyboard.dismiss()
    setOpen(false)
  }, [])
  const thinker = useStore(thinkerAtom)
  const ocMode = thinker === 'opencode'
  const hermesOnline = useStore(isConnectedAtom)
  // OpenCode is a local thinker with its own direct-HTTP server; the Hermes
  // gateway is intentionally not booted in that mode. Report connected and
  // skip all Hermes-only loading/polling effects so no "Starting your agent"
  // or offline chrome appears in OpenCode chat.
  const online = hermesOnline || ocMode
  // Tri-state: while the dial is in flight the app is neither connected nor
  // offline — flashing the dead-cloud icon for the ~1s connect window (or
  // longer on mobile data) read as "offline" to users mid-open.
  const connState = useStore(connectionState)
  const connecting = !ocMode && connState === 'connecting'
  // Measured width of the tray's right control cluster — the title's safe
  // inset (see trayTitleAbs below). Ref-latched: the cluster's layout is
  // stable once laid out, so setState only fires on a real width change,
  // never per render.

  // Shell subscriptions are flush-stable by construction (see the summary-key
  // computeds in lib/chat): during a streaming turn this component must NOT
  // re-render per 33ms message flush — the drawer open, the edge swipe, and
  // new-chat all wait on this same JS thread. Numbers and strings bail on
  // Object.is; the session map itself is ref-read (below), not subscribed.
  const pendingN = useStore(pendingCount)
  const busyKey = useStore(busyStoredKey)
  const busy = useMemo(() => (busyKey ? busyKey.split(',') : []), [busyKey])
  const attention = useStore(attentionById)
  // BUG-085: chats with an unanswered question keep their amber row dot even
  // after being opened (opening clears the event-driven mark).
  const pendingStored = useStore(pendingStoredIds)
  const current = useStore(activeStoredId)
  const summaryKey = useStore(sessionsSummaryKey)
  // Ref-read map: the latest sessionsById lands here synchronously on every
  // set(), but only a summary-string CHANGE re-renders the shell. The `recent`
  // memo below still sees fresh data whenever a real re-render happens.
  const sessionsRef = useRef(sessionsById.get())
  React.useEffect(
    () => sessionsById.listen((m) => { sessionsRef.current = m }),
    [],
  )
  const all = sessionsRef.current
  const rows = useStore(sessionRows)
  // Revive-to-top overlay: subscribing (not just ref-reading) means a bump —
  // send, or a message.start/complete for a background chat — recomputes the
  // drawer's `recent` immediately.
  const lastActiveMap = useStore(lastActiveByStoredId)

  // ── Swipe anywhere to open the drawer ────────────────────────────────────
  // The drawer's progress (0 closed → 1 open) lives here so this gesture and
  // the Sidebar's own edge-strip/panel drags drive one Animated.Value. The
  // catch strip inside Sidebar stays 28dp on purpose (a wider box-only strip
  // would swallow chat taps), so the OPEN drag is claimed here on the screen
  // root instead: non-capture, so descendant scrollables keep their gestures
  // (the vertical transcript, horizontal chip strips — they're asked first),
  // and a horizontal-dominant rightward drag anywhere else finger-tracks the
  // panel. Starting mid-screen also sidesteps the Android back-gesture edge
  // zone. The panel follows 1:1 and settles by distance + flick velocity.
  const { width } = useWindowDimensions()
  const drawerAnim = useRef(new Animated.Value(0)).current
  const panelWidth = drawerPanelWidth(width)
  const panelWidthRef = useRef(panelWidth)
  panelWidthRef.current = panelWidth
  const openRef = useRef(open)
  openRef.current = open
  const dragProgress = useRef(0)
  const moveSeen = useRef(false)
  // Flips on the first touch anywhere (see the capture observer below) so the
  // drawer's panel subtree is already mounted — and paid for — before a drag
  // starts moving it.
  const [primed, setPrimed] = useState(false)
  const openPan = useMemo(() => {
    const settle = (_e: GestureResponderEvent, g: PanResponderGestureState) => {
      // Fixed-duration legs on both outcomes: the release glide is the SAME
      // animation as the drawer open (and its close counterpart), just
      // starting from wherever the drag stopped — one consistent motion.
      if ((dir.rtl ? g.vx < -FLICK : g.vx > FLICK) || dragProgress.current > 0.5) openDrawer()
      else settleTo(drawerAnim, 0, CANCEL_MS)
    }
    return PanResponder.create({
      // Capture-phase touch-DOWN observer that never claims (returns false):
      // its only job is priming. Mounting the drawer at touch-down means the
      // SectionList mount cost lands while nothing is animating — mounting it
      // mid-drag froze the first swipe (a visible "cut off, then continue").
      onStartShouldSetPanResponderCapture: () => {
        setPrimed(true)
        return false
      },
      onStartShouldSetPanResponder: () => false,
      // The drawer docks LEFT in LTR and RIGHT in Arabic, so the open drag is
      // rightward only in LTR and leftward only in RTL (the Sidebar's own edge
      // strip and panel drags mirror with it, off this same progress value).
      onMoveShouldSetPanResponder: (_e, g) =>
        !openRef.current &&
        (dir.rtl ? g.dx < -EDGE_CLAIM : g.dx > EDGE_CLAIM) &&
        Math.abs(g.dx) > Math.abs(g.dy) * DOMINANCE,
      onPanResponderGrant: () => {
        // The drawer is opening: drop any composer IME now, not only on
        // release, so the panel never finger-tracks over a focused keyboard.
        Keyboard.dismiss()
        captureProgress(drawerAnim, dragProgress, moveSeen)
      },
      onPanResponderMove: (_e, g) => {
        const p = clamp01((dir.rtl ? -g.dx : g.dx) / panelWidthRef.current)
        dragProgress.current = p
        moveSeen.current = true
        drawerAnim.setValue(p)
      },
      onPanResponderRelease: settle,
      onPanResponderTerminate: settle,
    })
  }, [drawerAnim, dir.rtl, openDrawer])

  // The drawer's chat list comes from the gateway, so it has to be fetched.
  React.useEffect(() => {
    if (ocMode || !hermesOnline) return
    void loadSessions()
    void refreshRunningAutomations()
    // Refresh whenever the connection comes back.
  }, [hermesOnline, ocMode])

  // BUG-055: the 60s list/automations poll moved to the ROOT layout — one
  // interval for the whole app instead of one per mounted tab shell (tabs
  // stay mounted after first visit, so this used to become ~7 pollers).

  React.useEffect(() => {
    if (ocMode) return
    void loadCatalog().catch(() => {})
  }, [ocMode])

  // Pin/archive marks are app-local; restore them once at startup.
  React.useEffect(() => {
    void loadChatMarks()
    // Revive-to-top: local last-activity bumps survive restart, so the
    // drawer can bubble recently-used old chats before the first fetch.
    void loadLastActive()
  }, [])

  // Locale switches must re-render the drawer's copy (nav labels are tr()).
  const locale = useStore(localeAtom)
  const runningAuto = useStore(runningAutomationCount)

  // ── UI-1: project rail ───────────────────────────────────────────────────
  const projects = useStore(projectsAtom)
  const activeProjectId = useStore(activeProjectIdAtom)
  // Membership map from projects.tree — session.list rows carry no cwd or
  // project id on the current gateway, so this is what makes the filter real.
  const projectSessionIds = useStore(projectSessionIdsAtom)
  // Server-persisted detach markers (Slice A). Subscribed so both grouping
  // memos recompute the moment a tree refresh publishes a new set.
  const detachedSessionIds = useStore(detachedSessionIdsAtom)
  // Refresh the project tree on mount and whenever the connection comes back
  // (offline keeps the last tree).
  React.useEffect(() => {
    if (!hermesOnline || ocMode) return
    void refreshProjects()
  }, [hermesOnline, ocMode])
  // Inbox badge (slice C's module). It exists now, so this is a plain
  // subscription; the badge is a count of `ask` items only.
  const inboxN = useStore(inboxCount)

  const handleProject = useCallback((id: string | null) => {
    void setActiveProject(id)
  }, [])

  // "New project" lives in the drawer's ProjectList (its own dialog); the
  // shell only needs to re-read the tree + sessions after one is created.
  const handleNewProject = useCallback(() => {
    void refreshProjects()
    void loadSessions()
  }, [])

  // ── Drawer nav (ChatGPT-style): top block + Settings docked at the bottom ─
  // The Chats screen stays reachable via the chat header's search icon; the
  // drawer's own grouped chat list is the richer surface. Fleet/Crew are
  // hidden from the drawer (bots are profiles now, not a separate board) —
  // their routes and screens stay put for deep links and legacy surfaces.
  const topNav = useMemo<NavItem[]>(() => {
    // `locale` is read so tr() copy refreshes on a language switch.
    void locale
    return [
      { key: 'chat', label: tr('sidebar.chats'), icon: 'chatbubble-outline' },
      // Slice C's row definition (workspace.inboxNavItem) — one owner.
      inboxNavItem(inboxN),
      { key: 'browser', label: tr('sidebar.browser'), icon: 'globe-outline' },
      { key: 'themes', label: tr('sidebar.themes'), icon: 'color-palette-outline' },
      { key: 'terminal', label: tr('sidebar.terminal'), icon: 'terminal-outline' },
      { key: 'automations', label: tr('sidebar.automations'), icon: 'timer-outline', mochis: runningAuto },
      { key: 'library', label: tr('sidebar.library'), icon: 'library-outline', activeFor: 'connectors' },
    ]
  }, [runningAuto, inboxN, locale])

  const bottomNav = useMemo<NavItem[]>(() => {
    void locale
    return [{ key: 'settings', label: tr('sidebar.settings'), icon: 'settings-outline' }]
  }, [locale])

  const recent = useMemo<RecentChat[]>(() => {
    // The server list is the source of truth: it covers every stored
    // conversation, and `started_at` is a real timestamp. Falling back to the
    // in-memory store (for a chat created before the first fetch landed) is
    // ordered by creation time, never by the per-session `lastSeq`.
    // BUG-085: unanswered questions keep the amber dot even after the chat
    // was opened (opening clears the event-driven mark; the question still
    // blocks) — derived from pendingBySession, the source of truth.
    void locale // tr() copy below re-reads on a language switch
    const statusOf = (id: string) => rowStatus(busy.includes(id), attention[id], pendingStored.includes(id))

    // Bots and Sessions are different things (Bot Mode, BOT-MODE.md): bots
    // are profiles with ONE canonical Bot Chat each, reached through the
    // Fleet screen — never through this list. The shared store already drops
    // bot rows (lib/sessionList), and `isBotSessionRow` (lib/sessionRowMeta)
    // is applied again here so a row that reaches this memo by any other
    // path still cannot render.

    // Project-scoped sessions (Concept #3): when a named project is chosen on
    // the rail, show ONLY sessions belonging to that project; when Personal
    // (`activeProjectId == null`) is chosen, show ONLY sessions not assigned
    // to any named project.
    const selected = activeProjectId == null ? null : projects.find((p) => p.id === activeProjectId) ?? null
    const ownerIndex = buildSessionOwnerIndex(projectSessionIds)

    const inProject = (r: { id?: string; project_id?: string; cwd?: string }) => {
      const owner = projectIdForSession(r, ownerIndex, detachedSessionIds)
      if (!selected) return owner === null || owner === undefined
      return owner === selected.id
    }

    const fromServer = rows
      .filter((r) => !isBotSessionRow(r))
      .filter(inProject)
      .map((r) => {
      const title = r.title || r.preview?.slice(0, 60) || tr('sidebar.untitled')
      return {
      id: r.id,
      title,
      // Revive-to-top: started_at is creation time only, so a revived old
      // chat never bubbled. The local bump (bumpSessionActivity, in
      // sessionList) overlays the real last activity — max() of the two,
      // so groupChats buckets a revived chat into "Today" and sorts it
      // first. Server refreshes stay authoritative for content.
      ts: Math.max(toMs(r.started_at), lastActiveMap[r.id] ?? 0),
      status: statusOf(r.id),
      active: r.id === current,
      }
    })

    const seen = new Set(fromServer.map((c) => c.id))
    // In-memory entries are the OTHER half of the list — and the half the
    // bot leak actually came through. Server rows are filtered above, but a
    // Bot Chat OPENED this run lives in `sessionsById` (opening it is what
    // puts it there), carries no profile column, and its title is the
    // canonical "Bot Chat" — so unfiltered locals rendered one identical
    // "Bot Chat" row per bot the user had opened, right inside Sessions.
    // The markers that identify them, in order:
    //  1. lib/chat's server-only registry — every bot chat (and bot task
    //     session) is registered there with its owning profile the moment
    //     it opens (`trackServerOnlySession` in lib/botChat / chat).
    //  2. The canonical title itself, via the shared classifier — catches
    //     an entry whose registration was lost (e.g. a restored transcript).
    // Also deduped by stored id: two live handles for one stored chat
    // (resume + boot paint) must render ONE row, not twins.
    const localSeen = new Set<string>()
    const locals = Object.values(all)
      // `new:` pseudo ids are the optimistic new-chat window's stand-ins —
      // never drawer rows (their create may still fail).
      .filter((s) => s.storedId && !s.storedId.startsWith('new:') && !seen.has(s.storedId))
      .filter((s) => {
        if (localSeen.has(s.storedId)) return false
        localSeen.add(s.storedId)
        return true
      })
      .filter((s) => !isServerOnlySession(s.storedId) && !isBotSessionRow({ title: s.title }))
      .filter((s) => inProject({ id: s.storedId }))
      .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
      .map((s) => ({
        id: s.storedId,
        title: s.title || tr('sidebar.newChat'),
        ts: Math.max(s.createdAtMs ?? 0, lastActiveFor(s.storedId)),
        status: statusOf(s.storedId),
        active: s.storedId === current,
      }))

    // Uncapped: the sidebar's own search filters this list, and server rows
    // are bounded by the session.list fetch anyway.
    return [...locals, ...fromServer]
  }, [rows, all, busy, attention, current, pendingStored, lastActiveMap, activeProjectId, projects, projectSessionIds, detachedSessionIds, locale])

  // ── [12] per-project recent chats for the drawer's expandable rows ────────
  // Same `session.list` rows the `recent` memo renders, but NOT project-
  // filtered (the mini-lists must fill for every project, whatever is active)
  // and without the in-memory locals (they carry no project metadata yet —
  // they'd read as belonging to nothing, so they stay out instead of lying).
  // Same title/status/ts language as `recent`, so a mini-list row and its
  // full-list counterpart can never disagree. No new RPCs.
  const projectChats = useMemo<Record<string, RecentChat[]>>(() => {
    void locale
    const statusOf = (id: string) => rowStatus(busy.includes(id), attention[id], pendingStored.includes(id))
    const ownerIndex = buildSessionOwnerIndex(projectSessionIds)
    const out: Record<string, RecentChat[]> = {}
    for (const r of rows) {
      // Bots are not project sessions (same shared classifier as `recent`):
      // bot-profile rows and canonical Bot Chats never appear here.
      if (isBotSessionRow(r)) continue
      const pid = projectIdForSession(r, ownerIndex, detachedSessionIds)
      if (!pid) continue // null = Home bucket, undefined = unclassified
      const title = r.title || r.preview?.slice(0, 60) || tr('sidebar.untitled')
      const chat: RecentChat = {
        id: r.id,
        title,
        ts: Math.max(toMs(r.started_at), lastActiveMap[r.id] ?? 0),
        status: statusOf(r.id),
        active: r.id === current,
      }
      const arr = out[pid]
      if (arr) arr.push(chat)
      else out[pid] = [chat]
    }
    for (const pid of Object.keys(out)) out[pid].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
    return out
  }, [rows, busy, attention, current, pendingStored, lastActiveMap, projectSessionIds, detachedSessionIds, locale])

  // [12] "More" under a project's mini-list: activate the project and open the
  // Chats screen, which filters its rows on the active project.
  const openProjectChats = useCallback(
    (id: string) => {
      void setActiveProject(id)
      router.navigate('/(tabs)/sessions')
    },
    [router],
  )

  const go = useCallback(
    (key: string) => {
      // Skills and Models now live inside Settings (AGENT section); the Chats
      // screen is reachable from the chat header's search icon.
      const route =
        key === 'chat'
          ? '/(tabs)/chat'
          : key === 'inbox'
            ? '/(tabs)/inbox'
            : key === 'themes'
              ? '/(tabs)/themes'
              : key === 'library'
              ? '/(tabs)/connectors'
              : key === 'browser'
                ? '/(tabs)/browser'
                : key === 'terminal'
                  ? '/(tabs)/terminal'
                  : key === 'automations'
                    ? '/(tabs)/automations'
                    : '/(tabs)/settings'
      // navigate, never push: `/(tabs)` is a single route on the root stack,
      // so push mounts a whole fresh copy of every tab screen each tap —
      // navigate just switches the tab inside the instance we already have.
      router.navigate(route as never)
    },
    [router],
  )

  const startNew = useCallback(() => {
    // Navigate first — and the content swap is synchronous inside newChat
    // (a placeholder chat takes the screen in the same tick), with the
    // session.create RPC backgrounded behind it.
    router.navigate('/(tabs)/chat')
    void newChat().catch(() => {
      // The chat screen's retry banner surfaces the failure.
    })
  }, [router])

  const openChat = useCallback(
    (storedId: string) => {
      // Navigate first — and the content swap is synchronous inside
      // switchToSession (in-memory entry reuse, or a placeholder seeded from
      // the row + cached transcript), with the session.resume RPC
      // backgrounded behind it. Same shape as the notification deep-link in
      // app/_layout.tsx.
      router.navigate('/(tabs)/chat')
      void switchToSession(storedId).catch(() => {
        // The chat screen's retry banner surfaces the error.
      })
    },
    [router],
  )

  // ── Per-chat actions (surfaced by the sidebar's long-press / ⋯ menu) ──────
  // Each returns an error message for the dialog, or null on success —
  // react-native-web's Alert.alert is a no-op, so errors must render in-app.

  const liveIdOf = useCallback(
    (storedId: string) => Object.values(sessionsById.get()).find((s) => s.storedId === storedId)?.id,
    [],
  )

  const handlePinToggle = useCallback((id: string) => togglePin(id), [])
  const handleArchiveToggle = useCallback((id: string) => toggleArchive(id), [])

  const handleRename = useCallback(async (storedId: string, title: string) => {
    try {
      // BUG-006: session.title is a LIVE-session method — the row's stored
      // id 4001s ("session not found") and the title never lands anywhere.
      // Resolve the live handle first (minting one via a quiet resume when
      // the chat isn't tracked), then patch BOTH surfaces: the list row and
      // the in-memory entry the open chat's header reads.
      // `session.title` with an explicit title writes user-provenance; the
      // auto-titler never overwrites those, so a manual rename sticks.
      let live = liveIdOf(storedId)
      if (!live) live = (await resumeShared(storedId)).sessionId
      await rpc('session.title', { session_id: live, title })
      patchRowTitle([storedId], title)
      patchSession(live, { title })
      return null
    } catch (e) {
      return e instanceof Error ? e.message : tr('common.renameFailed')
    }
  }, [liveIdOf])

  const handleDelete = useCallback(async (storedId: string) => {
    try {
      // BUG-030: the UI detaches only AFTER a successful delete — the old
      // order (newChat() first) stranded the user in a fresh empty chat when
      // the delete failed, with the old row still listed. The gateway's
      // liveness is handled by closing the live handle below; the delete is
      // what must gate the screen swap.
      const live = liveIdOf(storedId)
      if (live) {
        try {
          await rpc('session.close', { session_id: live })
        } catch {
          // Best effort — a dead socket or an already-closed session must not
          // block the delete itself.
        }
      }
      try {
        await rpc('session.delete', { session_id: storedId })
      } catch (err) {
        // 'Session not found' means the backend already lost it (serve
        // reinstall / purge / re-pair to another machine) — the delete's goal
        // is achieved, so clean up locally instead of failing the row. Any
        // other error still surfaces.
        if (!isSessionNotFound(err)) throw err
      }
      const wasActive = activeStoredId.get() === storedId
      if (live) await forgetSession(live)
      if (wasActive) await newChat()
      // Drop the row so the drawer updates without waiting for a poll.
      sessionRows.set(sessionRows.get().filter((r) => r.id !== storedId))
      forgetChatMarks(storedId)
      return null
    } catch (e) {
      return e instanceof Error ? e.message : tr('common.deleteFailed')
    }
  }, [liveIdOf])
  const connColor = online ? C.greenSoft : connecting ? C.amber : C.amber
  const connLabel = online ? tr('shell.connected') : connecting ? tr('shell.connecting') : tr('shell.offline')

  // The back arrow only appears when there is somewhere to go back to: a
  // pushed screen passes `onBack` or the router already has history. Root-tab
  // screens (reached by switching a tab) keep the arrow hidden.
  const showBack = onBack != null || router.canGoBack()
  const handleBack = useCallback(() => {
    if (onBack) {
      onBack()
      return
    }
    if (router.canGoBack()) router.back()
  }, [onBack, router])

  // Connection dot + search + the caller's cluster. They sit in the bar's end
  // cluster in every mode so the dot's tap-to-reconnect and the search entry
  // point stay available across chrome modes. The drawer button LEADS the
  // cluster: the float pills exist only on the three flat-mode screens, so
  // every other screen's only drawer affordance was the edge swipe — the
  // panel-left tap must open the drawer everywhere a header renders.
  const rightCluster = (
    <View style={[s.rightCluster, { flexDirection: dir.row }]}>
      <HeaderButton onPress={openDrawer} accessibilityLabel={tr('chat.float.sidebar')}>
        <Icon name="panel-left" size={19} color={C.text} />
      </HeaderButton>
      <Pressable
        onPress={online ? undefined : () => { void retryNow().catch(() => {}) }}
        hitSlop={8}
        accessibilityRole={online ? undefined : 'button'}
        accessibilityLabel={connLabel}
        style={s.connDotHit}
      >
        <View style={[s.connDot, { backgroundColor: connColor, shadowColor: connColor }]} />
      </Pressable>
      {onSearch ? (
        <HeaderButton onPress={onSearch} accessibilityLabel={tr('shell.allChats')}>
          <Icon name="search" size={18} color={C.text} />
        </HeaderButton>
      ) : null}
      {right}
    </View>
  )

  return (
    <View style={s.root} {...openPan.panHandlers}>
      <ThemeBackdrop />
      {mode === 'flat' ? null : (
        <View style={[s.headerWrap, { paddingTop: insets.top + 4 }]}>
          {mode === 'top' ? (
            <TopBar right={rightCluster} />
          ) : showBack ? (
            <SubBar title={title ?? ''} onBack={handleBack} right={rightCluster} />
          ) : (
            <View style={s.bar}>
              <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.barTitleWrap]}>
                <Txt size={15} weight="600" numberOfLines={1}>{title}</Txt>
              </View>
              <View style={[s.barAct, { flexDirection: dir.row, [dir.rtl ? 'left' : 'right']: 2 }]}>
                {rightCluster}
              </View>
            </View>
          )}
        </View>
      )}

      <ScreenShellContext.Provider value={{ openDrawer, drawerOpen: open }}>
        <View style={s.body}>
          <ThemeDraftBar />
          {children}
        </View>
      </ScreenShellContext.Provider>

      <Sidebar
        open={open}
        progress={drawerAnim}
        primed={primed}
        onOpen={() => {
          // The cached rows paint with the first frame of the slide — the
          // drawer must OPEN instantly, not "open, then reload". The refresh
          // RPCs (session.list + the running overlay) run after the
          // animation settles, so their round-trip and the resulting list
          // re-render never compete with the gesture. A chat created on
          // another surface (or by a cron job) still appears, one beat late.
          InteractionManager.runAfterInteractions(() => {
            if (ocMode) return
            void loadSessions()
            // BUG-131 (client half): a turn started on another device marks
            // its row when this lands, not at the next 60s tick.
            void refreshRunningSessions()
          })
        }}
        onClose={closeDrawer}
        onRequestOpen={openDrawer}
        nav={topNav}
        bottomNav={bottomNav}
        projects={projects}
        activeProjectId={activeProjectId}
        onProject={handleProject}
        onNewProject={handleNewProject}
        projectChats={projectChats}
        onProjectChatsMore={openProjectChats}
        recent={recent}
        onNav={go}
        onNewChat={startNew}
        onOpenChat={openChat}
        onPinToggle={handlePinToggle}
        onArchiveToggle={handleArchiveToggle}
        onRename={handleRename}
        onDelete={handleDelete}
        footer={
          pendingN > 0 ? (
            <View style={[s.footerNote, { flexDirection: dir.row }]}>
              <Icon name="alert-circle" size={14} color={C.amber} />
              <Text style={s.footerText}>
                {pendingN > 1
                  ? tr('sidebar.pending.many', { n: pendingN })
                  : tr('sidebar.pending.one')}
              </Text>
            </View>
          ) : null
        }
      />
    </View>
  )
}

const makeS = () => StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  headerWrap: { paddingHorizontal: 12, paddingBottom: 6, zIndex: 20 },
  // Root-tab bar (no back target) — mirrors the kit SubBar's geometry so the
  // centred title and end cluster sit identically with or without the arrow.
  bar: { height: 46, justifyContent: 'center' },
  barTitleWrap: { alignItems: 'center', justifyContent: 'center' },
  barAct: { position: 'absolute', top: 1, alignItems: 'center', gap: 2 },
  connDotHit: { padding: 3 },
  connDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    shadowColor: C.greenSoft,
    shadowOpacity: 0.9,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 0 },
  },
  rightCluster: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  body: { flex: 1 },
  footerNote: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 },
  footerText: { color: C.amber, fontSize: 11.5, fontWeight: '700', flex: 1 },
})
