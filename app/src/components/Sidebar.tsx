import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  View,
  Pressable,
  StyleSheet,
  Animated,
  BackHandler,
  Easing,
  Image,
  Keyboard,
  PanResponder,
  Platform,
  ScrollView,
  TextInput,
  useWindowDimensions,
} from 'react-native'
import type { GestureResponderEvent, PanResponderGestureState, TextStyle, ViewStyle } from 'react-native'
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons'
import { Icon } from './Icon'
import { MochiMark } from './MochiMark'
import {
  Card,
  Field,
  GhostBtn,
  HeaderButton,
  IconBtn,
  IconTile,
  Kicker,
  PillBtn,
  PrimaryBtn,
  RoundBtn,
  Row,
  SectionLabel,
  Txt,
} from './ui'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  useKeyboardState,
  useReanimatedKeyboardAnimation,
} from 'react-native-keyboard-controller'
import RAnimated, { useAnimatedStyle } from 'react-native-reanimated'
import { router, usePathname } from 'expo-router'
import { useStore } from '@nanostores/react'
import { isConnected as isConnectedAtom } from '../lib/gateway'
import { archivedIds, pinnedIds } from '../lib/chatListState'
import type { RowStatus } from '../lib/attention'
import { thinkerAtom } from '../lib/thinker'
import { ocListSessions, ocSessionDir, describeOcError, type OcSession } from '../lib/opencodeClient'
import { ocSessionsCached, ocSessionsStore } from '../lib/ocSessionsCache'
import { findStoredIdForOcSession, rememberOcSessionDirs } from '../lib/opencodeChat'
import { openOcChat } from '../lib/chat'
import { projectIdForOcSession } from '../lib/projectScope'
import {
  shouldClaimPanelClose,
  shouldDismissImeOnPanelDrag,
  type PanelDragState,
  type PanelDragVector,
} from '../lib/sidebarKeyboard'
import { C, useStyles } from '../lib/theme'
import { useReduceMotion } from './useReduceMotion'
import { activeBotAtom } from '../lib/fleet'
import { detachedSessionIdsAtom, Identity } from '../lib/workspace'
import { DEFAULT_BOT_LABEL } from '../lib/botRosterMeta'
import { ProjectDialogs, type ProjectDialogRequest } from './ProjectList'
import { BotsRoster } from './BotsRoster'
import { tr, localeAtom, useDir } from '../lib/strings'
import type { ProjectRow } from '../lib/workspace'
import type { FleetProfile } from '../lib/fleet'

// ── OpenCode sessions drawer list (OPENCODE-MODE contract) ──────────────────
// In OpenCode mode the drawer's chat list is the OpenCode server's session
// list, not hermes session.rows. Fetched when the drawer opens; the 15s
// cache lives in src/lib/ocSessionsCache.ts so the chat transport can
// invalidate it the moment a turn creates/renames a session.

function formatOcTime(ms?: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

/**
 * Compact relative age ("2m", "3h", …) with the unit localized. The pure
 * helper in `lib/chatListState` only groups by day, so drawer rows format
 * their own timestamp with chrome.age.* keys (SPEC §3: localize relative
 * times at the render site rather than hardcoding English units).
 */
export function ageLabel(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return ''
  const delta = Date.now() - ms
  if (delta < 60_000) return tr('chrome.age.lessMinute')
  const mins = Math.floor(delta / 60_000)
  if (mins < 60) return tr('chrome.age.minutes', { n: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return tr('chrome.age.hours', { n: hours })
  const days = Math.floor(hours / 24)
  if (days < 7) return tr('chrome.age.days', { n: days })
  const weeks = Math.floor(days / 7)
  if (weeks < 5) return tr('chrome.age.weeks', { n: weeks })
  return tr('chrome.age.months', { n: Math.floor(days / 30) })
}

/** Drawer rows that are hermes-only surfaces — dropped in OpenCode mode. */
const OC_HIDDEN_NAV_KEYS = new Set(['inbox', 'automations', 'library'])

export interface NavItem {
  key: string
  label: string
  icon: keyof typeof Ionicons.glyphMap
  badge?: number
  /** Active automations: renders up to 3 mini Mochis, +N past that. */
  mochis?: number
  /**
   * Route slug this row belongs to when it differs from `key` — e.g. the
   * Library row opens /(tabs)/connectors for now, and the drawer highlights
   * by route suffix.
   */
  activeFor?: string
}

export interface RecentChat {
  id: string
  title: string
  /** Wall-clock ms of the chat's latest activity — drives the row's age. */
  ts?: number
  /**
   * Live status of the conversation: `input` (yellow — the agent asked
   * something), `done` (green — a reply landed while unwatched), `error`
   * (red), or `busy` (cyan pulse — a turn is streaming). Undefined = idle.
   */
  status?: RowStatus
  active?: boolean
}

/** Actions return an error message to show in the dialog, or null on success. */
type ChatAction = (id: string) => Promise<string | null>

interface Props {
  open: boolean
  onClose: () => void
  onOpen?: () => void
  /**
   * The shared 0→1 drawer progress, owned by ScreenShell so its
   * swipe-anywhere open gesture and this component's own edge/panel gestures
   * all drive one value.
   */
  progress: Animated.Value
  /**
   * True once the owner has seen any touch: mounts the panel subtree BEFORE
   * the first drag claims it, so the mount cost never freezes a moving drawer
   * (a mid-drag mount reads as the panel "cutting out" then catching up).
   */
  primed?: boolean
  /**
   * Ask the owner of `open` to open the drawer — fired by the edge-swipe
   * gesture. The gesture animates only the cancel cases; every release that
   * changes state routes through here so the open/close layout effect owns
   * the final animation leg, the query reset and the dialog drop.
   */
  onRequestOpen?: () => void
  nav: NavItem[]
  /**
   * Bottom-docked nav: rendered as a labelled bottom bar (Settings) pinned
   * at the panel's bottom edge, below the chat list / roster.
   */
  bottomNav?: NavItem[]
  /** Sessions | Bots switch, rendered directly under the brand row. */
  identity: Identity
  onIdentity: (i: Identity) => void
  /** Projects for the drawer's project list (Sessions mode only). */
  projects: ProjectRow[]
  activeProjectId: string | null
  /** Select a project; `null` = the default (Personal) bucket. */
  onProject: (id: string | null) => void
  onNewProject: () => void
  onProjectMenu?: (p: ProjectRow) => void
  /**
   * Per-project recent chats (session id → its most recent rows), supplied by
   * ScreenShell from the same `session.list` rows the drawer list already
   * renders. Retained in the props contract for `ScreenShell`; the rebuilt
   * workspace sidebar renders one flat chat list instead of per-project
   * mini-lists, so it is not read here.
   */
  projectChats?: Record<string, RecentChat[]>
  /**
   * "More" under a project's mini-list: retained in the props contract for
   * `ScreenShell` (see `projectChats`); unused by the rebuilt panel.
   */
  onProjectChatsMore?: (id: string) => void
  /** Bots mode roster source (`profiles.list` via `fleetProfiles`). */
  profiles?: readonly FleetProfile[]
  /**
   * Open a bot's canonical Bot Chat. Every row is a bot, `Moch` (the launch
   * profile) included — its Bot Chat is its ONE persistent conversation.
   */
  onOpenBot?: (profile: string) => void
  /** Open the bot create flow (the Fleet screen). */
  onNewBot?: () => void
  recent: RecentChat[]
  onNav: (key: string) => void
  onNewChat: () => void
  onOpenChat: (id: string) => void
  onPinToggle?: (id: string) => void
  onArchiveToggle?: (id: string) => void
  onRename?: (id: string, title: string) => Promise<string | null>
  onDelete?: ChatAction
  footer?: React.ReactNode
}

/**
 * Mount/unmount with a pop animation instead of solid appearing/disappearing.
 * visible=true mounts and eases to 1; visible=false eases back to 0 and only
 * then unmounts, so the exit transition actually plays. Overlays rendered with
 * this must keep their last data around while fading out (see the refs next
 * to each call site).
 */
function usePopFade(visible: boolean, inMs = 150, outMs = 130) {
  const anim = useRef(new Animated.Value(0)).current
  const [rendered, setRendered] = useState(visible)
  useEffect(() => {
    if (visible) {
      setRendered(true)
      const a = Animated.timing(anim, {
        toValue: 1,
        duration: inMs,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      })
      a.start()
      return () => a.stop()
    }
    const a = Animated.timing(anim, {
      toValue: 0,
      duration: outMs,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true,
    })
    a.start(({ finished }) => {
      if (finished) setRendered(false)
    })
    return () => a.stop()
  }, [visible, anim, inMs, outMs])
  return { anim, rendered }
}

// ── Drawer swipe tuning (A2-21) ──────────────────────────────────────────────
// Shared with ScreenShell, whose swipe-anywhere open gesture drives the same
// progress value and reuses the same claim/threshold language.
// EDGE_W: width of the edge catch strip while closed (left edge in LTR, right
// edge in RTL). Kept at 28 with no hitSlop — taps starting inside the strip
// are swallowed (RN has no touch re-dispatch), so the strip stays narrow AND
// starts below the top bar (EDGE_TOP_GAP) so it never covers the hamburger.
const EDGE_W = 28
// The top bar's bottom edge sits at insets.top + 52 (paddingTop 6 + 38dp
// circle + paddingBottom 8); 56 leaves a little slack under it.
const EDGE_TOP_GAP = 56
// px of horizontal travel before a drag claims the pan.
export const EDGE_CLAIM = 10
// |dx| must beat |dy| by this factor, so vertical list scrolls and taps win.
export const DOMINANCE = 1.5
// px/ms — the unit of gestureState.vx (dt is in ms timestamps).
export const FLICK = 0.25
export const OPEN_MS = 160
export const CLOSE_MS = 100
// Release below threshold while still closed → spring back.
export const CANCEL_MS = 120
// Release above threshold while still open → snap back open.
const SNAP_MS = 180

export const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)

/**
 * Concept #3 drawer width: 56dp project rail + focused right pane, capped at
 * 304dp so it leaves the conversation peeking cleanly on phones and tablets.
 */
export const drawerPanelWidth = (windowWidth: number) => Math.min(windowWidth * 0.86, 304)

/** The real Mochi design (mochi-svgs/mochi.svg) rasterized static, one per
    running-automation slot, in the app's three signal colors. */
const MOCHI_RUN = [
  require('../../assets/mochi-run-1.png'),
  require('../../assets/mochi-run-2.png'),
  require('../../assets/mochi-run-3.png'),
]

/**
 * Shared grant step for both pan responders: freeze any running settle and
 * snapshot the live gesture progress. For native-driven values the
 * stopAnimation callback resolves asynchronously (NativeAnimatedAPI.getValue),
 * so `moveSeenRef` guards against a late callback clobbering progress the
 * finger has already moved past.
 */
export function captureProgress(
  anim: Animated.Value,
  progressRef: { current: number },
  moveSeenRef: { current: boolean },
) {
  moveSeenRef.current = false
  anim.stopAnimation((v) => {
    if (!moveSeenRef.current) progressRef.current = v
  })
}

/**
 * Native-driven settle for the gesture CANCEL cases only (spring back closed
 * while still closed; snap back open while still open). Releases that change
 * drawer state go through onRequestOpen()/onClose() so the open/close layout
 * effect owns the final leg (prop-flip contract).
 */
export function settleTo(anim: Animated.Value, toValue: 0 | 1, duration: number) {
  Animated.timing(anim, { toValue, duration, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start()
}

/**
 * Workspace sidebar (SPEC-NEXT §5, showcase `#sidebar/main`), rebuilt on the
 * kit:
 *
 *   header (bare MochiMark + "Workspace" + collapse)
 *   project card (current project + a terminal button + Chats / Settings)
 *   "chat as" row (opens the bots roster — the Sessions | Bots switch)
 *   Chats (count + round plus, search, rows with the long-press menu) —
 *     or the Bots roster in the Bots identity
 *   collapsible Tools (the drawer's nav rows, a Terminal pill in the header)
 *   pending-questions footer
 *   bottom bar (Projects · Settings · Inbox)
 *
 * Implemented as an overlay rather than a Drawer navigator: the app already
 * routes through expo-router tabs, and an overlay keeps that intact while
 * giving the same "drawer slides over the conversation" behaviour. In Arabic
 * (RTL) the panel docks to the RIGHT edge and both the open/close animation
 * and its drag gestures mirror — the shared 0→1 progress value is unchanged.
 *
 * Every chat row exposes its actions through long-press or the trailing ⋯
 * button: pin, rename, archive, delete. Like ChatGPT, the menu is a small
 * popover anchored AT the row you pressed — not a bottom sheet — with icon
 * rows and no Cancel (tapping outside closes it), and every overlay fades and
 * scales in and out instead of popping solid. Dialogs are in-app overlays
 * rather than Alert.alert because react-native-web's Alert is a silent no-op.
 */
export function Sidebar({
  open,
  onClose,
  onOpen,
  progress,
  primed,
  onRequestOpen,
  nav,
  bottomNav,
  identity,
  onIdentity,
  projects,
  activeProjectId,
  onProject,
  onNewProject,
  onProjectMenu,
  profiles,
  onOpenBot,
  onNewBot,
  recent,
  onNav,
  onNewChat,
  onOpenChat,
  onPinToggle,
  onArchiveToggle,
  onRename,
  onDelete,
  footer,
}: Props) {
  const s = useStyles(makeS)
  const dir = useDir()
  // Locale switches must re-render the drawer's own copy (project labels,
  // search placeholder, section headers) — tr() reads the atom, not state.
  const locale = useStore(localeAtom)
  void locale
  const pathname = usePathname()
  // A row can own a route whose slug differs from its key (Library currently
  // opens the connectors screen); highlight by that slug when present.
  const activeKey = nav.find((n) => pathname?.endsWith(n.activeFor ?? n.key))?.key

  // ── OpenCode mode ── read from the atom directly: this component is mounted
  // by ScreenShell (not thinker-aware), so threading an ocMode prop through
  // would touch a file outside this slice. Same theme, different data.
  const thinker = useStore(thinkerAtom)
  const ocMode = thinker === 'opencode'
  // Boot vs failure: right after launch the gateway (and therefore the oc
  // server) is still starting. That is not an error — the list shows a
  // skeleton until the first successful connect, then fetches.
  const online = useStore(isConnectedAtom)
  // Slice A: server-persisted detach markers. The OC list groups by cwd, so
  // it must apply the same "detached beats path prefix" rule as ScreenShell's
  // row grouping — otherwise the same chat reads Personal in one surface and
  // project-owned in the other.
  const detachedSessionIds = useStore(detachedSessionIdsAtom)
  // Hermes-only nav rows drop; Chats, Terminal (and the docked Settings) stay.
  const shownNav = useMemo(
    () => (ocMode ? nav.filter((n) => !OC_HIDDEN_NAV_KEYS.has(n.key)) : nav),
    [nav, ocMode],
  )
  const shownBottomNav = useMemo(
    () => (ocMode ? (bottomNav ?? []).filter((n) => !OC_HIDDEN_NAV_KEYS.has(n.key)) : bottomNav),
    [bottomNav, ocMode],
  )
  // The OpenCode server's session list — the drawer's chat list in oc mode.
  const [ocSessions, setOcSessions] = useState<OcSession[]>([])
  const [ocLoading, setOcLoading] = useState(false)
  const [ocError, setOcError] = useState('')
  // OpenCode rows carry oc_* ids; detach markers are keyed by the Hermes
  // stored id recorded via ocRememberSession. Resolve the reverse map before
  // grouping so an oc_* id can never be mistaken for a detached srv_* id.
  const [ocStoredIds, setOcStoredIds] = useState<Record<string, string | null>>({})
  useEffect(() => {
    if (!ocMode || !open) return
    const cached = ocSessionsCached()
    if (cached) {
      setOcSessions(cached)
      setOcError('')
      return
    }
    // Booting: the gateway hasn't connected yet this run, so the oc server
    // cannot answer — show the skeleton, not a scary error. The effect
    // re-runs when `online` flips true and fetches then.
    if (!online) {
      setOcLoading(true)
      setOcError('')
      return
    }
    let alive = true
    setOcLoading(true)
    setOcError('')
    ocListSessions()
      .then((rows) => {
        if (!alive) return
        // Newest activity first (ordering is the caller's job per the wire
        // contract). Keep the full fetched list in cache so project filtering
        // below does not drop older project sessions behind 30 Personal rows.
        const sorted = [...(rows ?? [])]
          .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
        rememberOcSessionDirs(sorted)
        ocSessionsStore(sorted)
        setOcSessions(sorted)
        setOcLoading(false)
      })
      .catch((e: unknown) => {
        if (!alive) return
        setOcLoading(false)
        // describeOcError keeps OPENCODE-MODE's "every catch renders the
        // classifier" promise — a 403/500 must not read as a generic miss.
        setOcError(describeOcError(e) || tr('chrome.drawer.ocError'))
      })
    return () => { alive = false }
  }, [open, ocMode, online])
  useEffect(() => {
    let alive = true
    void (async () => {
      const next: Record<string, string | null> = {}
      await Promise.all(ocSessions.map(async (c) => {
        next[c.id] = await findStoredIdForOcSession(c.id).catch(() => null)
      }))
      if (alive) setOcStoredIds(next)
    })()
    return () => { alive = false }
  }, [ocSessions])
  const { width, height } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const anim = progress
  // Mount-on-first-open (A2-16, as revised for the web tab-order review): the
  // panel/dialog subtree renders on the first open and stays mounted forever
  // after — only the edge strip exists before that. Zero mount cost on every
  // subsequent open, and no invisible control is tabbable pre-first-use.
  const [everOpened, setEverOpened] = useState(false)
  // Fallback everOpened flip: if a drag ever moves progress before the
  // owner's touch-down priming lands, the panel still mounts — a
  // finger-tracking drag must be VISIBLE.
  useEffect(() => {
    const id = anim.addListener(({ value }) => {
      if (value > 0.01) setEverOpened(true)
    })
    return () => anim.removeListener(id)
  }, [anim])
  // Web only: after the close animation finishes, the panel subtree gets
  // display:'none' — RNW keeps role=button elements tabbable regardless of
  // pointerEvents/aria-hidden, and display:none is the only thing browsers
  // reliably drop from the tab order (it also blurs anything focused inside).
  const [dormant, setDormant] = useState(false)
  // The mockup's panel width — shared with the owner's swipe gesture via the
  // exported helper so both map finger pixels to the same 0→1 progress.
  const panelWidth = drawerPanelWidth(width)
  const [query, setQuery] = useState('')
  // Tools is a collapsible section in the panel body (showcase `#sidebar/main`).
  const [toolsOpen, setToolsOpen] = useState(true)
  // Archived chats stay hidden behind their own collapsible section, as before.
  const [archOpen, setArchOpen] = useState(false)
  // Project switcher: tapping the project card header reveals this inline list
  // (its mutations reuse ProjectDialogs, exactly as the old project rail did).
  const [pickerOpen, setPickerOpen] = useState(false)
  const [projectDialogReq, setProjectDialogReq] = useState<ProjectDialogRequest>(null)
  const projectDialogSeq = useRef(0)
  const nextProjectSeq = useCallback(() => {
    projectDialogSeq.current += 1
    return projectDialogSeq.current
  }, [])

  const namedProjects = useMemo(
    () => projects.filter((p) => !p.isNoProject),
    [projects],
  )
  const activeProject = useMemo(
    () => (activeProjectId == null ? null : namedProjects.find((p) => p.id === activeProjectId) ?? null),
    [activeProjectId, namedProjects],
  )
  const activeProjectName = activeProject?.name ?? tr('sidebar.personal')

  // OpenCode sessions filtered to the active project (Concept #3: choosing a
  // project shows ONLY that project's sessions; Personal shows unassigned ones).
  const ocFiltered = useMemo(() => {
    const projRows = projects.map((p) => ({ id: p.id, path: p.primaryPath, isNoProject: p.isNoProject }))
    const q = query.trim().toLowerCase()
    return ocSessions.filter((c) => {
      const pid = projectIdForOcSession(
        ocStoredIds[c.id], // undefined while the mapping is still loading
        projRows,
        ocSessionDir(c),
        detachedSessionIds,
      )
      const inProj = activeProject ? pid === activeProject.id : !pid
      if (!inProj) return false
      if (!q) return true
      return (c.title ?? '').toLowerCase().includes(q)
    }).slice(0, 30)
  }, [ocSessions, ocStoredIds, projects, activeProject, query, detachedSessionIds])

  // The current "chat as" identity: the active bot's display name, else the
  // default agent's, else the launch profile's bare label.
  const activeBot = useStore(activeBotAtom)
  const botName = useMemo(() => {
    const list = profiles ?? []
    const cur = activeBot ? list.find((p) => p.name === activeBot) : undefined
    if (cur) return cur.title
    const def = list.find((p) => p.isDefault)
    return def?.title ?? DEFAULT_BOT_LABEL
  }, [activeBot, profiles])

  // Tools = the drawer's destinations minus Chats (the project card's button)
  // and Terminal (the section header's pill).
  const toolsNav = useMemo(
    () => shownNav.filter((n) => n.key !== 'chat' && n.key !== 'terminal'),
    [shownNav],
  )

  // Bottom bar: derive presence/badges from the shell's arrays so a route the
  // thinker mode hides (Inbox in OpenCode) never renders a dead button.
  const settingsItem = useMemo(
    () => (shownBottomNav ?? []).find((n) => n.key === 'settings')
      ?? { key: 'settings', label: tr('sidebar.settings'), icon: 'settings-outline' as const },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownBottomNav, locale],
  )
  const inboxItem = useMemo(
    () => shownNav.find((n) => n.key === 'inbox'),
    [shownNav],
  )

  // Per-chat action state. The three overlays are mutually exclusive.
  const [menuFor, setMenuFor] = useState<RecentChat | null>(null)
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null)
  const [renaming, setRenaming] = useState<RecentChat | null>(null)
  const [renameText, setRenameText] = useState('')
  const [confirming, setConfirming] = useState<RecentChat | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)

  // Each overlay fades out before unmounting; the refs keep its data (chat +
  // anchor) available so the exit animation still has something to render.
  const menuOpen = menuFor != null
  const { anim: menuAnim, rendered: menuRendered } = usePopFade(menuOpen)
  const menuRef = useRef<{ chat: RecentChat; anchor: { x: number; y: number } } | null>(null)
  useEffect(() => {
    if (menuFor && menuAnchor) menuRef.current = { chat: menuFor, anchor: menuAnchor }
  }, [menuFor, menuAnchor])
  const shownMenu = menuRendered ? menuRef.current : null

  const renameOpen = renaming != null
  const { anim: renameAnim, rendered: renameRendered } = usePopFade(renameOpen)
  // BUG-133: the rename dialog's autoFocus input opened the keyboard straight
  // over the centered card (input, error and Cancel/Save under the IME). The
  // wrapper pads by the live IME height (chat-pad pattern), so the card stays
  // centered in the area ABOVE the keys — input and buttons always visible.
  // RNKC's height is NEGATIVE while the IME is up (0 closed → −imeHeight
  // open), so the proven positive form is `24 − height`; `24 + height`
  // subtracted the keyboard and never lifted.
  const kb = useReanimatedKeyboardAnimation()
  // IME visibility for gesture arbitration (selector form — the object form
  // re-renders on every per-frame keyboard field). Animation stays on the
  // native thread through the reanimated height below.
  const keyboardVisible = useKeyboardState((k) => k.isVisible)
  const renameKbPad = useAnimatedStyle(() => ({
    paddingBottom: Math.max(24 - kb.height.value, 24),
  }))
  // The panel body (results + footer + bottom bar) is the SINGLE bottom-inset
  // owner: at rest it keeps the panel's gutter above the nav bar, and while
  // the IME is up the (negative) height wins so the footer/bottom bar land
  // flush on the keys — no stacked safe-area inset, no dead band. Clamping
  // against the resting gutter keeps the ramp continuous (no hop).
  const drawerBodyKbPad = useAnimatedStyle(() => ({
    paddingBottom: Math.max(-kb.height.value, Math.max(insets.bottom, 10) + 12),
  }))
  const renameRef = useRef<RecentChat | null>(null)
  useEffect(() => {
    if (renaming) renameRef.current = renaming
  }, [renaming])
  const shownRename = renameRendered ? renameRef.current : null

  const confirmOpen = confirming != null
  const { anim: confirmAnim, rendered: confirmRendered } = usePopFade(confirmOpen)
  const confirmRef = useRef<RecentChat | null>(null)
  useEffect(() => {
    if (confirming) confirmRef.current = confirming
  }, [confirming])
  const shownConfirm = confirmRendered ? confirmRef.current : null

  const pinned = useStore(pinnedIds)
  const archived = useStore(archivedIds)

  // Render-synced refs: gesture and settle callbacks read live values through
  // these, so their identities never change and the effect below never re-fires
  // on parent re-renders (A2-19). Worst case of a briefly stale ref is clamped
  // visual misposition for one gesture.
  const openRef = useRef(open)
  openRef.current = open
  const panelWidthRef = useRef(panelWidth)
  panelWidthRef.current = panelWidth
  const widthRef = useRef(width)
  widthRef.current = width
  const dialogActiveRef = useRef(false)
  dialogActiveRef.current = !!(menuFor || renaming || confirming || projectDialogReq)
  const onOpenRef = useRef(onOpen)
  onOpenRef.current = onOpen
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onRequestOpenRef = useRef(onRequestOpen)
  onRequestOpenRef.current = onRequestOpen
  const onOpenChatRef = useRef(onOpenChat)
  onOpenChatRef.current = onOpenChat
  const searchInputRef = useRef<TextInput>(null)
  const searchFocusRef = useRef(false)
  // Live IME visibility for the PanResponder, whose identity must stay stable
  // across keyboard renders. `keyboardVisible` is the RNKC selector value.
  const keyboardVisibleRef = useRef(keyboardVisible)
  keyboardVisibleRef.current = keyboardVisible
  // True for the duration of a panel gesture that dismissed the IME: that
  // gesture may hide the keyboard but must settle back open, never close.
  const imeDismissGestureRef = useRef(false)
  // The claim-time decision for the gesture being negotiated (the keyboard
  // can hide between claim and grant; the same gesture must stay a dismiss).
  const panelDismissClaimRef = useRef(false)
  const progressRef = useRef(0)
  const moveSeenRef = useRef(false)
  const firstRun = useRef(true)

  // Open/close slide. A layout effect on the `open` prop flip, so no extra
  // render sits between the tap/gesture-release and the first animated frame;
  // the tree is already mounted (from the first open on). First run is a no-op:
  // ScreenShell mounts with open=false and anim already parks at 0 — this also
  // removes the old accidental mount-time loadSessions.
  useLayoutEffect(() => {
    if (firstRun.current) {
      firstRun.current = false
      return
    }
    if (open) {
      setDormant(false)
      setQuery('')
      // Fixed-duration leg, identical to the hamburger-open animation,
      // starting wherever the drag released: one consistent glide the user
      // already knows. (Scaling the duration by remaining distance made the
      // release speed depend on the release point — a fast whip from mid-drag
      // that reads as a jump, not a continuation.)
      Animated.timing(anim, { toValue: 1, duration: OPEN_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start()
      // A2-20: refresh when the drawer OPENS (ScreenShell's "always re-read
      // on open" intent). This used to fire in the close branch, where a
      // 200-row sessionRows.set landed mid chat-switch.
      onOpenRef.current?.()
      return
    }
    // Leaving also drops any open dialog so nothing survives into the next open.
    setMenuFor(null)
    setMenuAnchor(null)
    setRenaming(null)
    setConfirming(null)
    setDialogError(null)
    setPickerOpen(false)
    setProjectDialogReq(null)
    searchInputRef.current?.blur()
    const a = Animated.timing(anim, { toValue: 0, duration: CLOSE_MS, easing: Easing.in(Easing.cubic), useNativeDriver: true })
    a.start(({ finished }) => {
      if (finished && Platform.OS === 'web') setDormant(true)
    })
  }, [open, anim])

  // Android hardware back closes the drawer instead of navigating away
  // (BackHandler is a console-error stub on web, hence the platform gate).
  useEffect(() => {
    if (Platform.OS !== 'android' || !open) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onCloseRef.current?.()
      return true
    })
    return () => sub.remove()
  }, [open])

  const searching = query.trim().length > 0

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    // Search spans everything, including the archive.
    if (!q) return recent
    return recent.filter((c) => c.title.toLowerCase().includes(q))
  }, [recent, query])

  // Non-archived rows, pinned first (the old drawer bubbled pinned chats to
  // the top); archived chats live behind their own collapsible section.
  const visibleChats = useMemo(() => {
    if (searching) return filtered
    const active = filtered.filter((c) => !archived.includes(c.id))
    return [
      ...active.filter((c) => pinned.includes(c.id)),
      ...active.filter((c) => !pinned.includes(c.id)),
    ]
  }, [filtered, searching, archived, pinned])
  const archivedChats = useMemo(
    () => (searching ? [] : recent.filter((c) => archived.includes(c.id))),
    [recent, searching, archived],
  )

  // A2-22: memoized so the interpolation node (and its native-driver
  // attachment) isn't rebuilt on every render during search typing or churn.
  // The drawer docks LEFT in LTR and RIGHT in RTL; the progress value itself
  // is direction-agnostic (0 = closed, 1 = open).
  const translateX = useMemo(
    () => anim.interpolate({ inputRange: [0, 1], outputRange: [dir.rtl ? panelWidth : -panelWidth, 0] }),
    [anim, panelWidth, dir.rtl],
  )

  const closeDialogs = () => {
    setMenuFor(null)
    setMenuAnchor(null)
    setRenaming(null)
    setConfirming(null)
    setDialogError(null)
  }

  /**
   * ChatGPT-style: the menu pops open AT the row that was pressed. The kit
   * `Row` does not forward the press event, so the trailing ⋯ button (which
   * can) supplies the anchor; a long-press on the row itself falls back to a
   * best-effort position. Stable identity (width read through widthRef).
   */
  const handleRowMenu = useCallback((c: RecentChat, e?: GestureResponderEvent) => {
    const n = e?.nativeEvent
    setMenuAnchor({
      x: typeof n?.pageX === 'number' ? n.pageX : widthRef.current - 40,
      y: typeof n?.pageY === 'number' ? n.pageY : 220,
    })
    setMenuFor(c)
  }, [])

  const openRename = (c: RecentChat) => {
    setMenuFor(null)
    setRenaming(c)
    setRenameText(c.title)
    setDialogError(null)
  }

  const openDelete = (c: RecentChat) => {
    setMenuFor(null)
    setConfirming(c)
    setDialogError(null)
  }

  const saveRename = async () => {
    if (!renaming || dialogBusy) return
    const title = renameText.trim()
    if (!title) return
    setDialogBusy(true)
    setDialogError(null)
    const err = (await onRename?.(renaming.id, title)) ?? null
    setDialogBusy(false)
    if (err) setDialogError(err)
    else closeDialogs()
  }

  const runDelete = async () => {
    if (!confirming || dialogBusy) return
    setDialogBusy(true)
    setDialogError(null)
    const err = (await onDelete?.(confirming.id)) ?? null
    setDialogBusy(false)
    if (err) setDialogError(err)
    else closeDialogs()
  }

  // ── A2-21: edge swipe to open (mirrored in RTL) ──────────────────────────
  // Lives on a 28dp strip on the leading edge that only exists while closed.
  // Positive-dx-only claim in LTR (negative in RTL) so opposite drags never
  // grab; onStart is false so taps stay inert (accepted dead zone). Releases
  // that open route through onRequestOpen so the layout effect owns the final
  // leg.
  const edgePan = useMemo(() => {
    const settle = (_e: GestureResponderEvent, g: PanResponderGestureState) => {
      const opening = dir.rtl ? g.vx < -FLICK : g.vx > FLICK
      if (opening || progressRef.current > 0.5) {
        if (onRequestOpenRef.current) onRequestOpenRef.current()
        else settleTo(anim, 0, CANCEL_MS) // unwired owner: spring back, no stuck state
      } else {
        settleTo(anim, 0, CANCEL_MS)
      }
    }
    return PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_e, g) =>
        !openRef.current &&
        (dir.rtl ? g.dx < -EDGE_CLAIM : g.dx > EDGE_CLAIM) &&
        Math.abs(g.dx) > Math.abs(g.dy) * DOMINANCE,
      onPanResponderGrant: () => {
        // Wake the display:none'd subtree (web) so the drag is visible.
        if (Platform.OS === 'web') setDormant(false)
        // The drawer is opening: abandon any IME on the composer behind it
        // immediately, so focus leaves the chat as the panel starts moving.
        Keyboard.dismiss()
        captureProgress(anim, progressRef, moveSeenRef)
      },
      onPanResponderMove: (_e, g) => {
        const p = clamp01((dir.rtl ? -g.dx : g.dx) / panelWidthRef.current)
        progressRef.current = p
        moveSeenRef.current = true
        anim.setValue(p)
      },
      onPanResponderRelease: settle,
      // Stolen mid-gesture: settle by the same rule instead of sticking half-open.
      onPanResponderTerminate: settle,
    })
  }, [anim, dir.rtl])

  // ── A2-21: drag toward the leading edge to close (mirrored in RTL) ────────
  // Capture-phase so it beats the row Pressables, the long-press, the scrim
  // tap and scrolling — but only on horizontal-dominant drags while open,
  // with no dialog up and the search field not focused (text-selection drags
  // must keep selecting). While the IME is up, a horizontal panel drag is a
  // ONE-GESTURE dismissal that settles back open; the same gesture can never
  // also close the drawer.
  const panelPan = useMemo(() => {
    const dragState = (): PanelDragState => ({
      open: openRef.current,
      keyboardVisible: keyboardVisibleRef.current,
      searchFocused: searchFocusRef.current,
      dialogActive: dialogActiveRef.current,
    })
    const dragVector = (g: PanResponderGestureState): PanelDragVector => ({
      dx: g.dx,
      dy: g.dy,
      rtl: dir.rtl,
      edgeClaim: EDGE_CLAIM,
      dominance: DOMINANCE,
    })
    const settle = (_e: GestureResponderEvent, g: PanResponderGestureState) => {
      const dismissedIme = imeDismissGestureRef.current
      imeDismissGestureRef.current = false
      // An external close (hardware back, tap) can land mid-gesture; never
      // let this release fight it by settling the panel back open.
      if (!openRef.current) return
      // The keyboard-dismiss gesture always settles back open, even though
      // `keyboardVisible` has flipped false by release time. Never close.
      if (dismissedIme) {
        progressRef.current = 1
        settleTo(anim, 1, SNAP_MS)
        return
      }
      const closing = dir.rtl ? g.vx > FLICK : g.vx < -FLICK
      if (closing || progressRef.current < 0.5) onCloseRef.current?.()
      else settleTo(anim, 1, SNAP_MS)
    }
    return PanResponder.create({
      onStartShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponderCapture: (_e, g) => {
        // A granted dismiss gesture never re-claims as a panel close.
        if (imeDismissGestureRef.current) return false
        const state = dragState()
        const drag = dragVector(g)
        // Latch the mode at CLAIM time: the keyboard can hide between claim
        // and grant, but the same gesture must still never close the panel.
        const dismissIme = shouldDismissImeOnPanelDrag(state, drag)
        panelDismissClaimRef.current = dismissIme
        return dismissIme || shouldClaimPanelClose(state, drag)
      },
      onPanResponderGrant: (_e, g) => {
        // `panelDismissClaimRef` covers a keyboard that hid between claim and
        // grant (the same gesture must stay a dismissal); the live check
        // covers one that appeared in that window (never close with an IME).
        if (
          panelDismissClaimRef.current ||
          shouldDismissImeOnPanelDrag(dragState(), dragVector(g))
        ) {
          imeDismissGestureRef.current = true
          progressRef.current = 1
          // Focus must leave the drawer's search / the composer behind the
          // scrim; Keyboard.dismiss() is the repo's proven blur path.
          Keyboard.dismiss()
          return
        }
        imeDismissGestureRef.current = false
        captureProgress(anim, progressRef, moveSeenRef)
      },
      onPanResponderMove: (_e, g) => {
        // Suppressed for the whole dismissal gesture: the drawer must not
        // follow the finger (and must not look half-closed mid-dismiss).
        if (imeDismissGestureRef.current) return
        const p = clamp01(1 + (dir.rtl ? -g.dx : g.dx) / panelWidthRef.current)
        progressRef.current = p
        moveSeenRef.current = true
        anim.setValue(p)
      },
      onPanResponderRelease: settle,
      onPanResponderTerminate: settle,
    })
  }, [anim, dir.rtl])

  // A2-18: stable identities for everything the list re-renders.
  const handleCloseDrawer = useCallback(() => onCloseRef.current?.(), [])
  const handleOpenChat = useCallback((id: string) => onOpenChatRef.current(id), [])

  // A2-22: memoized dialog scales — stable interpolation nodes.
  const menuScale = useMemo(() => menuAnim.interpolate({ inputRange: [0, 1], outputRange: [0.88, 1] }), [menuAnim])
  const renameScale = useMemo(() => renameAnim.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }), [renameAnim])
  const confirmScale = useMemo(() => confirmAnim.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }), [confirmAnim])

  // Applied only AFTER the close animation finishes (web), so it never kills
  // an in-flight slide; the open layout-effect clears it before sliding in.
  const dormantStyle: ViewStyle | undefined = dormant ? { display: 'none' } : undefined

  // Mount-on-first-open gate: flips during render (React re-runs the component
  // before committing), so the subtree mounts in the same commit as open=true
  // — or as the owner's first touch (primed), which pre-pays the mount so a
  // drag never freezes mid-swipe while the panel mounts.
  if ((open || primed) && !everOpened) setEverOpened(true)

  if (!everOpened) {
    // First run: only the edge strip is mounted — nothing under the closed
    // drawer is blocked, and no invisible control exists to tab into.
    return (
      <View style={[StyleSheet.absoluteFill, s.layerZ]} pointerEvents="box-none">
        <View
          style={[
            s.edgeStrip,
            { top: insets.top + EDGE_TOP_GAP },
            dir.rtl ? { right: 0 } : { left: 0 },
          ]}
          pointerEvents="box-only"
          {...edgePan.panHandlers}
        />
      </View>
    )
  }

  const menuPinned = shownMenu ? pinned.includes(shownMenu.chat.id) : false
  const menuArchived = shownMenu ? archived.includes(shownMenu.chat.id) : false

  // Popover geometry: in LTR its right edge hugs the press point (the ⋯
  // button) growing leftward — in RTL the press point is on the panel's left
  // side, so it grows rightward. Vertically it aligns just above the press
  // point and clamps to the window.
  const MENU_W = 240
  const MENU_H = 4 * 46 + 12
  const anchor = shownMenu?.anchor
  const menuLeft = anchor
    ? dir.rtl
      ? Math.max(8, Math.min(anchor.x + 6, width - MENU_W - 8))
      : Math.max(8, Math.min(anchor.x - MENU_W - 6, width - MENU_W - 8))
    : 0
  const menuTop = anchor ? Math.max(insets.top + 8, Math.min(anchor.y - 10, height - MENU_H - 16)) : 0

  // The panel docks to the leading physical edge and carries its hairline on
  // the inner side (mockup .drawer-panel: border-right in LTR; mirrored for
  // Arabic so the drawer slides in from the RIGHT).
  const panelEdge: ViewStyle = dir.rtl
    ? {
        right: 0,
        borderLeftWidth: 1,
        borderLeftColor: C.border,
        shadowOffset: { width: -12, height: 0 },
      }
    : { left: 0, borderRightWidth: 1, borderRightColor: C.border }

  const botsView = !ocMode && identity === 'bots'
  const showFooter = !ocMode && !botsView && footer != null

  const go = (key: string) => {
    onNav(key)
    onClose()
  }

  const toggleIdentity = () => {
    if (ocMode) return
    onIdentity(identity === 'bots' ? 'sessions' : 'bots')
  }

  const openProjectMenu = (p: ProjectRow) => {
    nextProjectSeq()
    onProjectMenu?.(p)
    setProjectDialogReq({ kind: 'menu', project: p, seq: projectDialogSeq.current })
  }
  const openNewProject = () => {
    nextProjectSeq()
    setProjectDialogReq({ kind: 'new', seq: projectDialogSeq.current })
  }
  const selectProject = (id: string | null) => {
    onProject(id)
    setPickerOpen(false)
  }

  // The current-project card (showcase .dcard): tile + name, a round terminal
  // button, then the Chats / Settings buttons. The tile+name is pressable to
  // reveal the inline project switcher (select / new / per-project actions).
  const projectCard = (
    <Card style={s.projCard}>
      <View style={[s.projRow, { flexDirection: dir.row }]}>
        <Pressable
          onPress={() => setPickerOpen((v) => !v)}
          style={({ pressed }) => [s.projNameHit, { flexDirection: dir.row }, pressed && s.projNamePressed]}
          accessibilityRole="button"
          accessibilityState={{ expanded: pickerOpen }}
          accessibilityLabel={tr('chrome.drawer.switchProject', { name: activeProjectName })}
        >
          <IconTile name="folder" />
          <Txt size={14.5} weight="700" numberOfLines={1} style={s.grow}>
            {activeProjectName}
          </Txt>
          <Icon name={pickerOpen ? 'chevron-up' : 'chevron-down'} size={14} color={C.textFaint} />
        </Pressable>
        <RoundBtn
          icon="square-terminal"
          size={28}
          onPress={() => go('terminal')}
          accessibilityLabel={tr('sidebar.terminal')}
        />
      </View>

      {pickerOpen ? (
        <View style={s.picker}>
          <Row
            lead={<View style={[s.pickerDot, { backgroundColor: activeProjectId == null ? C.accent : C.textFaint }]} />}
            title={tr('sidebar.personal')}
            selected={activeProjectId == null}
            onPress={() => selectProject(null)}
            accessibilityLabel={tr('chrome.drawer.switchProject', { name: tr('sidebar.personal') })}
          />
          {namedProjects.map((p) => (
            <Row
              key={p.id}
              lead={<View style={[s.pickerDot, { backgroundColor: p.color || C.accent }]} />}
              title={p.name}
              selected={activeProjectId === p.id}
              onPress={() => selectProject(p.id)}
              onLongPress={() => openProjectMenu(p)}
              accessibilityLabel={tr('chrome.drawer.switchProject', { name: p.name })}
            />
          ))}
          <Row
            lead={<Icon name="plus" size={16} color={C.accent} />}
            title={tr('sidebar.newProject')}
            onPress={openNewProject}
            accessibilityLabel={tr('sidebar.newProject')}
          />
        </View>
      ) : null}

      <View style={[s.projBtns, { flexDirection: dir.row }]}>
        <GhostBtn
          style={s.projBtn}
          onPress={() => go('chat')}
          accessibilityLabel={tr('sidebar.chatsSection')}
        >
          <Icon name="message-square" size={15} color={C.text} />
          <Txt size={12.5} weight="500">{tr('sidebar.chatsSection')}</Txt>
        </GhostBtn>
        <GhostBtn
          style={s.projBtn}
          onPress={() => go('settings')}
          accessibilityLabel={tr('sidebar.settings')}
        >
          <Icon name="sliders-horizontal" size={15} color={C.text} />
          <Txt size={12.5} weight="500">{tr('sidebar.settings')}</Txt>
        </GhostBtn>
      </View>
    </Card>
  )

  // "Chat as" row — opens the bots roster (today's Sessions | Bots switch).
  const chatAsRow = (
    <Row
      lead={<IconTile name="bot" />}
      title={
        <View>
          <Txt size={9.5} weight="600" color={C.textMuted} style={{ letterSpacing: dir.rtl ? 0 : 1 }}>
            {tr('sidebar.chatAs')}
          </Txt>
          <Txt size={13.5} weight="600" numberOfLines={1}>{botName}</Txt>
        </View>
      }
      chevron
      selected={botsView}
      onPress={toggleIdentity}
      accessibilityLabel={tr('sidebar.chatAs')}
    />
  )

  const searchRow = (
    <View style={[s.searchRow, { flexDirection: dir.row }]}>
      <Field
        ref={searchInputRef}
        value={query}
        onChangeText={setQuery}
        placeholder={ocMode ? tr('chrome.drawer.searchOc') : tr('sidebar.searchChats')}
        autoCorrect={false}
        autoCapitalize="none"
        editable={open}
        returnKeyType="search"
        accessibilityLabel={ocMode ? tr('chrome.drawer.searchOc') : tr('sidebar.searchChats')}
        onFocus={() => {
          searchFocusRef.current = true
        }}
        onBlur={() => {
          searchFocusRef.current = false
        }}
        wrapStyle={s.searchField}
      />
      {query ? (
        <Pressable
          onPress={() => setQuery('')}
          hitSlop={8}
          style={({ pressed }) => [s.clearBtn, pressed && s.iconBtnPressed]}
          accessibilityLabel={tr('sidebar.clearSearch')}
        >
          <Icon name="close" size={14} color={C.textFaint} />
        </Pressable>
      ) : null}
    </View>
  )

  const emptyChats = (
    <View style={s.emptyProj}>
      <MochiMark size={38} mood="sleepy" />
      <Txt size={13} color={C.textFaint} center style={s.emptyProjText}>
        {tr('chrome.drawer.noProjectChats', { name: activeProjectName })}
      </Txt>
      <PrimaryBtn
        onPress={() => {
          onNewChat()
          onClose()
        }}
        style={s.emptyNewBtn}
        accessibilityLabel={tr('sidebar.newChat')}
      >
        <Icon name="plus" size={14} color={C.onAccent} />
        <Txt size={12.5} weight="500" color={C.onAccent}>{tr('sidebar.newChat')}</Txt>
      </PrimaryBtn>
    </View>
  )

  const renderChatRow = (c: RecentChat) => {
    const isPinned = pinned.includes(c.id)
    const age = ageLabel(c.ts)
    return (
      <Row
        key={c.id}
        lead={<StatusDot status={c.status} />}
        title={c.title}
        selected={c.active}
        onPress={() => {
          handleCloseDrawer()
          handleOpenChat(c.id)
        }}
        onLongPress={() => handleRowMenu(c)}
        accessibilityLabel={age ? `${tr('sidebar.openChat', { title: c.title })}, ${age}` : tr('sidebar.openChat', { title: c.title })}
        end={
          <>
            {isPinned ? <Icon name="pin" size={11} color={C.textFaint} /> : null}
            {age ? <Txt size={10.5} color={C.textFaint}>{age}</Txt> : null}
            <Pressable
              style={s.rowMenu}
              hitSlop={6}
              onPress={(e) => handleRowMenu(c, e)}
              accessibilityLabel={tr('sidebar.chatOptions', { title: c.title })}
            >
              <Icon name="ellipsis-vertical" size={15} color={C.textFaint} />
            </Pressable>
          </>
        }
      />
    )
  }

  const renderOcRow = (c: OcSession) => (
    <Row
      key={c.id}
      title={c.title || tr('sidebar.untitled')}
      end={
        c.time?.updated
          ? <Txt size={10} color={C.textFaint} mono numberOfLines={1}>{formatOcTime(c.time.updated)}</Txt>
          : null
      }
      onPress={() => {
        onClose()
        // Navigate FIRST, same contract as the hermes recent-chat rows and
        // every other deep-link hand-off.
        router.navigate('/(tabs)/chat')
        void openOcChat(c.id, c.title).catch(() => {})
      }}
      accessibilityLabel={tr('chrome.drawer.openOc', { title: c.title || tr('sidebar.untitled') })}
    />
  )

  const renderToolRow = (item: NavItem) => {
    const on = item.key === activeKey
    return (
      <Row
        key={item.key}
        lead={<Icon name={item.icon} size={18} color={on ? C.accentText : C.accent} />}
        title={item.label}
        selected={on}
        onPress={() => go(item.key)}
        accessibilityLabel={item.label}
        end={
          <>
            {item.mochis ? (
              <View
                style={[s.mochiRunRow, { flexDirection: dir.row }]}
                accessibilityLabel={
                  item.mochis === 1
                    ? tr('sidebar.running.one')
                    : tr('sidebar.running.many', { n: item.mochis })
                }
              >
                {Array.from({ length: Math.min(item.mochis, 3) }).map((_, i) => (
                  <Image
                    key={i}
                    source={MOCHI_RUN[i]}
                    style={[s.mochiMini, i > 0 && (dir.rtl ? s.mochiMiniOverlapRtl : s.mochiMiniOverlap)]}
                  />
                ))}
                {item.mochis > 3 ? (
                  <Txt size={9.5} weight="700" color={C.textFaint} style={s.mochiMore}>
                    +{item.mochis - 3}
                  </Txt>
                ) : null}
              </View>
            ) : null}
            {item.badge ? (
              <View style={[s.navBadge, item.key === 'inbox' ? s.navBadgeAmber : s.navBadgeTint]}>
                <Txt size={10} weight="700" color={item.key === 'inbox' ? C.amber : C.textDim}>
                  {item.badge > 9 ? '9+' : item.badge}
                </Txt>
              </View>
            ) : null}
          </>
        }
      />
    )
  }

  const chatsHead = (
    <SectionLabel
      icon="message-square"
      count={ocMode ? ocFiltered.length : visibleChats.length}
      action={
        <RoundBtn
          icon="plus"
          size={28}
          onPress={() => {
            onNewChat()
            onClose()
          }}
          accessibilityLabel={tr('sidebar.newChat')}
        />
      }
    >
      {tr('sidebar.chatsSection')}
    </SectionLabel>
  )

  const chatsBody = ocMode ? (
    ocLoading ? (
      <View accessibilityLabel={tr('chrome.drawer.ocLoading')}>
        {[0, 1, 2].map((i) => (
          <View key={i} style={[s.skeletonRow, { opacity: 0.55 - i * 0.15 }]}>
            <View style={[s.skeletonLine, { width: `${74 - i * 16}%` }]} />
            <View style={[s.skeletonLine, s.skeletonLineSub]} />
          </View>
        ))}
      </View>
    ) : ocError ? (
      <Txt size={13} color={C.textFaint} style={s.ocStateText}>{ocError}</Txt>
    ) : ocFiltered.length ? (
      ocFiltered.map(renderOcRow)
    ) : searching ? (
      <Txt size={13} color={C.textFaint} style={s.noMatch}>
        {tr('sidebar.noMatch', { query: query.trim() })}
      </Txt>
    ) : (
      emptyChats
    )
  ) : visibleChats.length ? (
    visibleChats.map(renderChatRow)
  ) : searching ? (
    <Txt size={13} color={C.textFaint} style={s.noMatch}>
      {tr('sidebar.noMatch', { query: query.trim() })}
    </Txt>
  ) : archivedChats.length ? null : (
    // All chats archived: the archive section below still renders, so the
    // "no chats yet" hero would be a lie.
    emptyChats
  )

  // Archived chats: a collapsible section at the bottom of the list, hidden by
  // default (the old drawer kept them out of the main list too).
  const archivedSection = !ocMode && !searching && archivedChats.length > 0 ? (
    <View>
      <Pressable
        onPress={() => setArchOpen((v) => !v)}
        accessibilityRole="button"
        accessibilityState={{ expanded: archOpen }}
        accessibilityLabel={`${tr(archOpen ? 'sidebar.collapse' : 'sidebar.expand')} ${tr('sidebar.archivedChats')}`}
      >
        <SectionLabel
          icon={archOpen ? 'chevron-down' : dir.rtl ? 'chevron-left' : 'chevron-right'}
          count={archivedChats.length}
        >
          {tr('sidebar.archivedChats')}
        </SectionLabel>
      </Pressable>
      {archOpen ? archivedChats.map(renderChatRow) : null}
    </View>
  ) : null

  return (
    // box-none: the overlay itself never blocks the screen underneath — only
    // the edge strip (while closed) and the scrim/panel (while open) catch.
    <View style={[StyleSheet.absoluteFill, s.layerZ]} pointerEvents="box-none">
      {/* Leading-edge catch strip (A2-21). Starts below the top bar so it never
          covers the hamburger; 28dp wide, no hitSlop (accepted dead zone). */}
      <View
        style={[
          s.edgeStrip,
          { top: insets.top + EDGE_TOP_GAP },
          dir.rtl ? { right: 0 } : { left: 0 },
        ]}
        pointerEvents={open ? 'none' : 'box-only'}
        {...edgePan.panHandlers}
      />
      <Animated.View
        style={[StyleSheet.absoluteFill, { backgroundColor: C.scrim, opacity: anim }, dormantStyle]}
        pointerEvents={open ? 'auto' : 'none'}
        {...panelPan.panHandlers}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel={tr('sidebar.closeMenu')} />
      </Animated.View>

      <Animated.View
        style={[
          s.panel,
          panelEdge,
          {
            width: panelWidth,
            transform: [{ translateX }],
          },
          dormantStyle,
        ]}
        pointerEvents={open ? 'auto' : 'none'}
        aria-hidden={!open}
        importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}
        {...panelPan.panHandlers}
      >
        {/* ── Header: bare MochiMark + "Workspace" + collapse ─────────────── */}
        <View style={[s.head, { paddingTop: insets.top + 8, flexDirection: dir.row }]}>
          <MochiMark size={26} />
          <Kicker style={s.workspaceLabel}>{tr('chrome.drawer.workspace')}</Kicker>
          <View style={s.grow} />
          <HeaderButton onPress={onClose} accessibilityLabel={tr('sidebar.collapseSidebar')}>
            <Icon name={dir.rtl ? 'chevrons-right' : 'chevrons-left'} size={18} color={C.textDim} />
          </HeaderButton>
        </View>

        {/* Body owns the bottom inset + IME lift (one owner, footer + bar too). */}
        <RAnimated.View style={[s.bodyWrap, drawerBodyKbPad]}>
          {botsView ? (
            <View style={s.botsWrap}>
              <View style={s.botsTop}>
                {projectCard}
                {chatAsRow}
              </View>
              <View style={s.rosterWrap}>
                <BotsRoster
                  profiles={profiles ?? []}
                  onOpenBot={(key) => {
                    onClose()
                    onOpenBot?.(key)
                  }}
                  onNewBot={() => {
                    onClose()
                    onNewBot?.()
                  }}
                  onCloseDrawer={onClose}
                  active={open}
                />
              </View>
            </View>
          ) : (
            <ScrollView
              style={s.scroll}
              contentContainerStyle={s.scrollBody}
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
            >
              {projectCard}
              {chatAsRow}
              {chatsHead}
              {searchRow}
              {chatsBody}
              {archivedSection}

              {/* ── Tools: collapsible list with the Terminal pill ─────────── */}
              <Pressable
                onPress={() => setToolsOpen((v) => !v)}
                accessibilityRole="button"
                accessibilityState={{ expanded: toolsOpen }}
                accessibilityLabel={tr('sidebar.toolsSection')}
              >
                <SectionLabel
                  icon={toolsOpen ? 'chevron-down' : dir.rtl ? 'chevron-left' : 'chevron-right'}
                  count={toolsNav.length}
                  action={
                    <PillBtn
                      label={tr('sidebar.terminal')}
                      icon="square-terminal"
                      onPress={() => go('terminal')}
                    />
                  }
                >
                  {tr('sidebar.toolsSection')}
                </SectionLabel>
              </Pressable>
              {toolsOpen ? toolsNav.map(renderToolRow) : null}
            </ScrollView>
          )}

          {showFooter ? (
            <Pressable
              style={({ pressed }) => [s.pendingCard, { flexDirection: dir.row }, pressed && s.rowPressed]}
              onPress={() => go('inbox')}
              accessibilityRole="button"
              accessibilityLabel={tr('chrome.drawer.pendingView')}
            >
              <View style={s.pendingBody}>{footer}</View>
              <Txt size={11} color={C.amber}>
                {tr('chrome.drawer.view')} {dir.rtl ? '←' : '→'}
              </Txt>
            </Pressable>
          ) : null}

          {/* ── Bottom bar: Projects · Settings · Inbox ───────────────────── */}
          <View style={[s.bottomBar, { flexDirection: dir.row }]}>
            <IconBtn
              name="folder"
              label={tr('sidebar.projects')}
              onPress={() => {
                onClose()
                router.navigate('/(tabs)/projects' as never)
              }}
            />
            <IconBtn
              name="settings"
              label={settingsItem.label}
              onPress={() => go(settingsItem.key)}
            />
            {inboxItem ? (
              <IconBtn
                name="inbox"
                label={inboxItem.label}
                badge={(inboxItem.badge ?? 0) > 0}
                onPress={() => go('inbox')}
              />
            ) : null}
          </View>
        </RAnimated.View>
      </Animated.View>

      {/* Project actions / create — the old project rail's dialogs, verbatim. */}
      <ProjectDialogs
        request={projectDialogReq}
        onSelect={onProject}
        onNewProject={onNewProject}
        active={open}
      />

      {/* ── Per-chat popover, anchored where the row was pressed ──────────── */}
      {shownMenu ? (
        <View style={s.overlay} pointerEvents="box-none">
          <Animated.View style={[StyleSheet.absoluteFill, s.menuScrim, { opacity: menuAnim }]}>
            <Pressable style={StyleSheet.absoluteFill} onPress={closeDialogs} accessibilityLabel={tr('sidebar.closeMenu')} />
          </Animated.View>
          <Animated.View
            style={[s.menuCard, { left: menuLeft, top: menuTop, opacity: menuAnim, transform: [{ scale: menuScale }] }]}
          >
            <MenuRow
              icon="pin-outline"
              label={menuPinned ? tr('sidebar.unpin') : tr('sidebar.pin')}
              onPress={() => {
                onPinToggle?.(shownMenu.chat.id)
                closeDialogs()
              }}
            />
            <MenuRow icon="pencil-outline" label={tr('sidebar.rename')} onPress={() => openRename(shownMenu.chat)} />
            <MenuRow
              icon="archive-outline"
              label={menuArchived ? tr('sidebar.unarchive') : tr('sidebar.archive')}
              onPress={() => {
                onArchiveToggle?.(shownMenu.chat.id)
                closeDialogs()
              }}
            />
            <MenuRow
              icon="trash-can-outline"
              label={tr('sidebar.delete')}
              danger
              onPress={() => openDelete(shownMenu.chat)}
            />
          </Animated.View>
        </View>
      ) : null}

      {/* ── Rename dialog ─────────────────────────────────────────────────── */}
      {shownRename ? (
        <View style={s.overlay}>
          <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: C.scrim, opacity: renameAnim }]}>
            <Pressable style={StyleSheet.absoluteFill} onPress={closeDialogs} accessibilityLabel={tr('sidebar.cancel')} />
          </Animated.View>
          <RAnimated.View style={renameKbPad}>
            <Animated.View style={[s.dialogCard, { opacity: renameAnim, transform: [{ scale: renameScale }] }]}>
              <Txt style={s.dialogTitle}>{tr('sidebar.renameChatTitle')}</Txt>
              <TextInput
                style={[
                  s.dialogInput,
                  { textAlign: dir.textAlign, writingDirection: dir.writingDirection },
                ]}
                value={renameText}
                onChangeText={setRenameText}
                autoFocus
                selectTextOnFocus
                maxLength={200}
                onSubmitEditing={() => void saveRename()}
                accessibilityLabel={tr('sidebar.chatName')}
              />
              {dialogError ? <Txt style={s.dialogError}>{dialogError}</Txt> : null}
              <View style={[s.dialogButtons, { flexDirection: dir.row }]}>
                <Pressable style={[s.dialogBtn, dialogBusy && s.dialogBtnBusy]} onPress={closeDialogs} disabled={dialogBusy}>
                  <Txt style={s.dialogBtnText}>{tr('sidebar.cancel')}</Txt>
                </Pressable>
                <Pressable
                  style={[s.dialogBtnPrimary, (dialogBusy || !renameText.trim()) && s.dialogBtnBusy]}
                  onPress={() => void saveRename()}
                  disabled={dialogBusy || !renameText.trim()}
                >
                  <Txt style={s.dialogBtnPrimaryText}>{tr('sidebar.save')}</Txt>
                </Pressable>
              </View>
            </Animated.View>
          </RAnimated.View>
        </View>
      ) : null}

      {/* ── Delete confirmation ───────────────────────────────────────────── */}
      {shownConfirm ? (
        <View style={s.overlay}>
          <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: C.scrim, opacity: confirmAnim }]}>
            <Pressable style={StyleSheet.absoluteFill} onPress={closeDialogs} accessibilityLabel={tr('sidebar.cancel')} />
          </Animated.View>
          <Animated.View style={[s.dialogCard, { opacity: confirmAnim, transform: [{ scale: confirmScale }] }]}>
            <Txt style={s.dialogTitle}>{tr('sidebar.deleteChatTitle')}</Txt>
            <Txt style={s.dialogBody}>
              {tr('sidebar.deleteChatBody', { title: shownConfirm.title })}
            </Txt>
            {dialogError ? <Txt style={s.dialogError}>{dialogError}</Txt> : null}
            <View style={[s.dialogButtons, { flexDirection: dir.row }]}>
              <Pressable style={[s.dialogBtn, dialogBusy && s.dialogBtnBusy]} onPress={closeDialogs} disabled={dialogBusy}>
                <Txt style={s.dialogBtnText}>{tr('sidebar.cancel')}</Txt>
              </Pressable>
              <Pressable
                style={[s.dialogBtnDanger, dialogBusy && s.dialogBtnBusy]}
                onPress={() => void runDelete()}
                disabled={dialogBusy}
              >
                <Txt style={s.dialogBtnDangerText}>{tr('sidebar.delete')}</Txt>
              </Pressable>
            </View>
          </Animated.View>
        </View>
      ) : null}
    </View>
  )
}

/**
 * The status dot every chat row (sidebar + Chats screen) renders. Attention
 * states are static and colored; `busy` pulses — it is the only transient
 * one, and the pulse is what separates "working" from "finished, unread".
 */
export function StatusDot({ status }: { status?: RowStatus }) {
  const pulse = useRef(new Animated.Value(1)).current
  // BUG-056: honor reduce-motion LIVE — the busy pulse renders static (full
  // opacity) under the OS setting.
  const reduceMotion = useReduceMotion()
  useEffect(() => {
    if (status !== 'busy' || reduceMotion) return
    const a = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.25, duration: 650, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 650, useNativeDriver: true }),
      ]),
    )
    a.start()
    return () => a.stop()
  }, [status, pulse, reduceMotion])
  if (!status) return null
  const color = status === 'input' ? C.amber : status === 'done' ? C.greenSoft : status === 'error' ? C.red : C.accent
  return (
    <Animated.View
      accessibilityLabel={tr(
        status === 'input' ? 'status.input' : status === 'done' ? 'status.done' : status === 'error' ? 'status.error' : 'status.busy',
      )}
      style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color, opacity: status === 'busy' ? pulse : 1 }}
    />
  )
}

/** One icon row inside the anchored chat menu. */
function MenuRow({
  icon,
  label,
  danger,
  onPress,
}: {
  icon: keyof typeof MaterialCommunityIcons.glyphMap
  label: string
  danger?: boolean
  onPress: () => void
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <Pressable
      style={({ pressed }) => [s.menuRow, { flexDirection: dir.row }, pressed && s.menuRowPressed]}
      onPress={onPress}
      accessibilityLabel={label}
    >
      <MaterialCommunityIcons name={icon} size={18} color={danger ? C.red : C.text} />
      <Txt size={14.5} color={danger ? C.red : C.text} style={s.menuRowLabel}>{label}</Txt>
    </Pressable>
  )
}

/**
 * The drawer's dialog card language (title / input / body / buttons), shared
 * by the chat dialogs and the project dialogs (ProjectList). One definition,
 * so a second dialog style can never drift in. Values mirror the mockup's
 * sheet card + ghost/primary buttons.
 */
function makeDialogStyles() {
  // `satisfies` (not a `: Type` annotation) keeps the literal types — a widened
  // `string` for alignSelf/fontWeight leaks into StyleSheet.create and breaks
  // every style in this sheet.
  return {
    dialogCard: {
      width: '88%',
      maxWidth: 400,
      alignSelf: 'center',
      backgroundColor: C.bgElev,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 20,
      padding: 18,
      gap: 12,
    },
    dialogTitle: { color: C.text, fontSize: 15, fontWeight: '800' },
    dialogBody: { color: C.textDim, fontSize: 12.5, lineHeight: 18 },
    dialogError: { color: C.red, fontSize: 12 },
    dialogInput: {
      backgroundColor: C.inputBg,
      borderRadius: 11,
      borderWidth: 1,
      borderColor: C.border,
      color: C.text,
      fontSize: 13,
      paddingHorizontal: 11,
      paddingVertical: 9,
      minHeight: 38,
    },
    dialogButtons: { justifyContent: 'flex-end', gap: 8, marginTop: 4 },
    dialogBtn: {
      minHeight: 34,
      paddingHorizontal: 12,
      borderRadius: 11,
      justifyContent: 'center',
      backgroundColor: C.bgElev,
      borderWidth: 1,
      borderColor: C.border,
    },
    dialogBtnBusy: { opacity: 0.5 },
    dialogBtnText: { color: C.text, fontSize: 12.5, fontWeight: '600' },
    dialogBtnPrimary: {
      minHeight: 36,
      paddingHorizontal: 14,
      borderRadius: 11,
      justifyContent: 'center',
      backgroundColor: C.accent,
    },
    dialogBtnPrimaryText: { color: C.onAccent, fontSize: 13, fontWeight: '700' },
    dialogBtnDanger: {
      minHeight: 36,
      paddingHorizontal: 14,
      borderRadius: 11,
      justifyContent: 'center',
      backgroundColor: C.red,
    },
    dialogBtnDangerText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  } satisfies Record<string, ViewStyle | TextStyle>
}

/**
 * Exported so ProjectList's dialogs reuse the exact same card/button styles.
 * A hoisted function declaration on purpose: ProjectList imports back from
 * this module (sidebar → project list → dialog styles), and a hoisted binding
 * is initialized at module instantiation, so the cycle can never observe a
 * temporal dead zone.
 */
export function makeDialogS() {
  return StyleSheet.create(makeDialogStyles())
}

const makeS = () => StyleSheet.create({
  // Explicit stacking floor: the drawer's subtree must paint above the chat
  // screen's floating elements (the model chip carries a zIndex of its own
  // and was drawing over the open drawer on Android).
  layerZ: { zIndex: 50, elevation: 50 },
  // Leading-edge catch strip for the swipe-to-open gesture. `top` is set
  // inline (insets.top + EDGE_TOP_GAP); left/right is set inline so it mirrors
  // in RTL.
  edgeStrip: {
    position: 'absolute',
    bottom: 0,
    width: EDGE_W,
  },
  panel: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    backgroundColor: C.bgCard,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOpacity: 0.45,
    shadowRadius: 40,
    shadowOffset: { width: 12, height: 0 },
    elevation: 16,
  },
  // Header: bare MochiMark, uppercase "Workspace", collapse.
  head: {
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 8,
    minHeight: 60,
  },
  workspaceLabel: {
    marginTop: 0,
    marginBottom: 0,
    flexShrink: 1,
  },
  grow: { flex: 1, minWidth: 0 },

  // Body column: card / chat-as / chats / tools + footer + bottom bar.
  bodyWrap: { flex: 1, minHeight: 0 },
  botsWrap: { flex: 1, minHeight: 0 },
  botsTop: { paddingHorizontal: 12, paddingTop: 2 },
  rosterWrap: { flex: 1, minHeight: 0, paddingHorizontal: 12 },
  scroll: { flex: 1 },
  scrollBody: { paddingHorizontal: 12, paddingTop: 2, paddingBottom: 16 },

  // Current-project card (showcase .dcard).
  projCard: { padding: 10, marginBottom: 10 },
  projRow: { alignItems: 'center', gap: 10 },
  projNameHit: { alignItems: 'center', gap: 10, flex: 1, minWidth: 0, borderRadius: 8 },
  projNamePressed: { opacity: 0.7 },
  projBtns: { gap: 8, marginTop: 10 },
  projBtn: { flex: 1 },
  // Inline project switcher under the card header.
  picker: {
    marginTop: 8,
    paddingTop: 4,
    borderTopWidth: 1,
    borderTopColor: C.borderSoft,
  },
  pickerDot: { width: 8, height: 8, borderRadius: 4, flexShrink: 0 },

  // Search row under the Chats header.
  searchRow: { alignItems: 'center', gap: 6, marginTop: 4, marginBottom: 6 },
  searchField: { flex: 1 },
  clearBtn: { width: 26, height: 26, alignItems: 'center', justifyContent: 'center' },
  iconBtnPressed: { opacity: 0.5 },

  // Empty / no-match states.
  emptyProj: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 28,
    paddingHorizontal: 16,
    gap: 10,
  },
  emptyProjText: { lineHeight: 18 },
  emptyNewBtn: { marginTop: 4 },
  noMatch: { paddingHorizontal: 8, paddingVertical: 12 },
  ocStateText: { paddingHorizontal: 8, paddingVertical: 12 },

  // OpenCode loading skeleton.
  skeletonRow: {
    gap: 7,
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  skeletonLine: { height: 12, borderRadius: 6, backgroundColor: C.border },
  skeletonLineSub: { height: 9, borderRadius: 5, opacity: 0.6, width: '38%' },

  // Chat-row trailing menu (age + ⋯).
  rowMenu: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowPressed: { backgroundColor: C.bgHover },

  // Running-automation mini-Mochis on a Tools row.
  mochiRunRow: { alignItems: 'center' },
  mochiMini: { width: 16, height: 16, resizeMode: 'contain' },
  mochiMiniOverlap: { marginLeft: -5 },
  mochiMiniOverlapRtl: { marginRight: -5 },
  mochiMore: { marginHorizontal: 2 },

  // Count badges on the Tools rows.
  navBadge: {
    minWidth: 18,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 99,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navBadgeTint: { backgroundColor: C.btnTint },
  navBadgeAmber: { backgroundColor: C.amberSoft },

  // Amber pending-questions card above the bottom bar.
  pendingCard: {
    alignItems: 'center',
    gap: 6,
    marginHorizontal: 12,
    marginBottom: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: C.amberSoft,
    // The mockup's amber hairline (rgba(245,165,36,0.28)); amber is identical
    // in both themes, so this literal is theme-safe.
    borderWidth: 1,
    borderColor: 'rgba(245,165,36,0.28)',
  },
  pendingBody: { flex: 1, minWidth: 0 },

  // Bottom bar: Projects · Settings · Inbox.
  bottomBar: {
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingTop: 8,
    paddingHorizontal: 8,
    borderTopWidth: 1,
    borderTopColor: C.borderSoft,
  },

  // Anchored chat menu + dialogs — in-app overlays (Alert.alert is a no-op on
  // web). The container carries no background: each overlay fades its own
  // scrim so the whole thing can animate in and out.
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
  },
  menuScrim: { backgroundColor: 'rgba(0,0,0,0.28)' },
  menuCard: {
    position: 'absolute',
    width: 240,
    borderRadius: 12,
    backgroundColor: C.bgElev,
    borderWidth: 1,
    borderColor: C.border,
    paddingVertical: 6,
    shadowColor: '#000000',
    shadowOpacity: 0.45,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
    elevation: 16,
  },
  menuRow: {
    alignItems: 'center',
    gap: 14,
    minHeight: 46,
    paddingHorizontal: 14,
    borderRadius: 8,
  },
  menuRowPressed: { backgroundColor: C.bgHover },
  menuRowLabel: { flex: 1 },

  // Chat dialogs + project dialogs: one shared definition (makeDialogStyles).
  ...makeDialogStyles(),
})
