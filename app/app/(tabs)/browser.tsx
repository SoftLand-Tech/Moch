import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  View,
  Pressable,
  TextInput,
  ScrollView,
  StyleSheet,
  AppState,
  BackHandler,
  Platform,
  Modal,
  type LayoutChangeEvent,
} from 'react-native'
import { WebView } from 'react-native-webview'
import type { WebViewNavigation } from 'react-native-webview'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { useRouter } from 'expo-router'
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller'
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated'
import * as Haptics from 'expo-haptics'
import { useStore } from '@nanostores/react'
import { ScreenShell, useScreenShell } from '../../src/components/ScreenShell'
import { Icon } from '../../src/components/Icon'
import { C, useStyles } from '../../src/lib/theme'
import { Card, Elev, Field, HeaderButton, PrimaryBtn, RoundBtn, SheetGrabber, Txt } from '../../src/components/ui'
import { useDir, useT } from '../../src/lib/strings'
import {
  browserViewportAtom,
  emulatedDeviceSize,
  getBrowserViewport,
  loadBrowserViewport,
  selectBrowserViewport,
  viewportInjection,
  BROWSER_VIEWPORT_PROFILES,
  type BrowserViewportId,
} from '../../src/lib/browserViewport'
import {
  ensureBrowserRelay,
  browserTabs,
  activeTabId,
  relayStatus,
  handoffRequestAtom,
  addTab,
  closeTab,
  switchTab,
  updateTab,
  syncActiveUrl,
  refreshTabTargetIds,
  createTargetRemapRetry,
  type TargetRemapRetry,
} from '../../src/lib/browserRelay'
import {
  browserTaskAtom,
  dismissBrowserTask,
  startBrowserTask,
  stopBrowserTask,
  takeoverBrowserTask,
  type BrowserTaskState,
} from '../../src/lib/browserTask'
import { checkTabWatch } from '../../src/lib/openInBrowser'

/**
 * Moch Browser (BUILD-PLAN.md B1) — the visible, multi-tab WebView pool the
 * embedded agent drives over the CDP relay.
 *
 * Contract with the native side:
 *  - Screen mount calls ensureBrowserRelay() FIRST (relay + debug switch),
 *    then mounts one real <WebView> per tab. Inactive tabs stay MOUNTED (1px,
 *    opaque, untouchable): a detached WebView stops producing frames and CDP
 *    degrades, but a full-size hidden one can paint stale frames over the
 *    visible page on Android.
 *  - Every navigation state change syncs the live URL into the relay, whose
 *    /json/list filter makes the agent's "first page target" THIS tab.
 *  - Tab lifecycle is RN-owned: CDP cannot create or focus WebView targets,
 *    and the relay 405s /json/new|close|activate to keep that single owner.
 *  - Ask Moch starts a background quick task pinned to this tab (see
 *    lib/browserTask.ts) — the screen never navigates away and the active chat
 *    stays untouched. The compact strip under the Ask row owns Stop / Take
 *    over; the global BrowserHandoffPrompt owns tool-triggered handoffs.
 *
 * Redesign pass: the chrome is showcase #browser/page — tab-chip strip with a
 * round "+", 26px history/reload controls over a mono URL field, an
 * "Ask Moch" toggle that reveals the accent-rimmed Ask row, the accent
 * load-progress line, and the WebView pool framed in an m-card. Relay
 * boot/error states render as cards INSIDE that viewport so the mockup's
 * booting screen keeps the chrome visible. All prior behavior is unchanged:
 * speed-pass hydration, ref-based reload, history + hardware Back, haptics,
 * URL-bar focus ergonomics, and the memoized TabChip/TabPage memo boundary
 * that keeps store ticks and keystrokes out of the WebView pool. The URL bar
 * and Ask row are top-anchored; BUG-133's kbPad on the pool container is the
 * pool's single keyboard owner.
 *
 * Viewport pass: a device toolbar opens a native chooser with the viewport
 * presets (phone/tablet/wide tablet/laptop/desktop), their exact dimensions,
 * and a Fit-to-window toggle. An emulated preset is drawn as a bordered device
 * frame with the exact device aspect ratio, centered on a quiet stage inside
 * the card (Phone fills the card). The WebView is sized EXACTLY to that frame
 * and the page's meta viewport declares the device width without an initial
 * scale, so Android's overview zoom fills the frame edge to edge: the whole
 * site is contained by default, pinch-zoom still works, and nothing is ever
 * scaled natively (a transformed WebView surface is what used to leak a band).
 * The atom in lib/browserViewport.ts is shared with AgentBrowserHost, so the
 * agent's hidden tab runs the same profile as the visible one. Only a preset
 * or fit-mode change reloads the existing WebViews in place — never a resize
 * or the keyboard — so typing in a page input or submitting a URL is safe.
 * Target re-mapping retries until a slow reload registers its replacement.
 */

const HOME_URL = 'https://www.google.com'

/** Breathing room between the card edge and the emulated device. */
const STAGE_INSET = 10
/** The emulated device frame's border; the WebView sits inside it. */
const DEVICE_BORDER = 1

type WVRef = React.ComponentRef<typeof WebView> | null

export default function Browser() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const insets = useSafeAreaInsets()
  const router = useRouter()
  // BUG-133: tapping a web-page input (a search box in the page itself) opens
  // the IME over the pool with no inset handling anywhere — react-native-
  // webview has none built-in under edge-to-edge. The chat-pad pattern on
  // the pool container shrinks the page viewport to the keyboard's top edge,
  // so in-page inputs can always be scrolled/scrolled-into view above the keys.
  // The URL bar and Ask-Moch row are top-anchored and stay put.
  const kb = useReanimatedKeyboardAnimation()
  const kbPad = useAnimatedStyle(() => ({ paddingBottom: -kb.height.value }))
  const tabs = useStore(browserTabs)
  const activeId = useStore(activeTabId)
  const profileId = useStore(browserViewportAtom)
  const profile = getBrowserViewport(profileId)
  const profileResponsive = profile.responsive === true
  // The dark stage inside the card. `resting` is the tallest height seen at
  // the current width (keyboard closed). Presets keep their width when the
  // keyboard opens (a tall frame only gets shorter), so the in-page re-pin
  // only matters for real width changes such as rotation or split-screen.
  const [stage, setStage] = useState({ width: 0, height: 0, resting: 0 })
  const onStageLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    if (width <= 0 || height <= 0) return
    setStage((prev) => {
      const sameWidth = Math.abs(prev.width - width) < 0.5
      const resting = sameWidth ? Math.max(prev.resting, height) : height
      if (sameWidth && Math.abs(prev.height - height) < 0.5 && Math.abs(prev.resting - resting) < 0.5) return prev
      return { width, height, resting }
    })
  }, [])
  const deviceSize = useMemo(
    () => emulatedDeviceSize(profile, stage, STAGE_INSET),
    [profile, stage],
  )
  // Fit vs actual size is a PAGE-level switch, never a native transform. The
  // WebView is sized EXACTLY to the visible device frame. Fit mode pins the
  // page scale to the fit scale (so no pinch-zoom in Fit; Phone and Actual size
  // keep it), and the in-page script re-pins when the frame width changes, so
  // the page is not reloaded.
  const [fitToWindow, setFitToWindow] = useState(true)
  // Phone is a live responsive page: it fills the card, no device frame.
  const pageFit = profileResponsive ? true : fitToWindow
  const viewportKey = `${profileId}:${pageFit ? 'fit' : 'actual'}`
  // Fit mode pins the page scale (floored) so Android WebView cannot zoom into
  // a focused field. The WebView box is the device frame minus its border on
  // each side. Presets keep their width when the keyboard opens (a tall frame
  // only gets shorter), so the in-page re-pin only matters for real width
  // changes such as rotation or split-screen.
  const viewportLockScale = useMemo(() => {
    if (profileResponsive || !fitToWindow || !deviceSize) return undefined
    const s = (deviceSize.width - DEVICE_BORDER * 2) / profile.cssWidth
    return Number.isFinite(s) && s > 0 ? Math.floor(s * 10000) / 10000 : undefined
  }, [profileResponsive, fitToWindow, deviceSize, profile.cssWidth])
  const viewportJs = useMemo(
    () => viewportInjection(profileId, pageFit, viewportLockScale),
    [profileId, pageFit, viewportLockScale],
  )
  const status = useStore(relayStatus)
  const task = useStore(browserTaskAtom)
  const handoff = useStore(handoffRequestAtom)
  // Speed pass: hydrate from the store AgentBrowserHost already wrote — when
  // the relay is up (the common case, it boots at app launch), the chrome and
  // the first tab paint on frame 1 instead of behind a spinner. The ensure
  // still runs below; a mid-flight relay death flips relayBad via the store.
  const [booting, setBooting] = useState(() => !(relayStatus.get()?.running ?? false))
  const [askOpen, setAskOpen] = useState(false)
  const [viewportOpen, setViewportOpen] = useState(false)
  /** Bumped to remount (recreate) a tab's WebView after a renderer crash. */
  const [renderKeys, setRenderKeys] = useState<Record<string, number>>({})
  /** Real current URL per tab (in-page navigations never rewrite the requested url). */
  const liveUrls = useRef<Record<string, string>>({})
  /** Per-tab WebView refs — reload/goBack/goForward run on the LIVE instance
   * (no remount: a reminted DevTools target id breaks the agent's attach). */
  const wvRefs = useRef<Record<string, WVRef>>({})
  /** Per-tab nav flags (canGoBack/canGoForward) — refs, not state: they feed
   * the URL row buttons + the hardware Back handler without pool re-renders. */
  const navFlags = useRef<Record<string, { canGoBack?: boolean; canGoForward?: boolean }>>({})
  const [canBack, setCanBack] = useState(false)
  const [canFwd, setCanFwd] = useState(false)
  /** Stable per-tab WebView handler bundles — see getHandlers below. */
  const tabHandlers = useRef(new Map<string, TabPageHandlers>())
  /** Last profile+fit mode applied to the WebView pool (no mount reload). */
  const appliedViewport = useRef<string | null>(null)
  /** Bounded post-reload target re-map driver (re-armed by each tab's load end). */
  const targetRemap = useRef<TargetRemapRetry | null>(null)
  if (!targetRemap.current) {
    targetRemap.current = createTargetRemapRetry({
      refresh: () => refreshTabTargetIds(true),
      snapshot: () => new Map(browserTabs.get().map((t) => [t.id, t.targetId])),
      pending: (baseline) => browserTabs.get()
        .filter((t) => !t.targetId || t.targetId === baseline.get(t.id))
        .map((t) => t.id),
      schedule: (fn, ms) => {
        const id = setTimeout(fn, ms)
        return { cancel: () => clearTimeout(id) }
      },
      attempts: 8,
      intervalMs: 500,
    })
  }

  useEffect(() => {
    let cancelled = false
    // Speed pass: the first tab mounts NOW (WebView creation + DNS/TLS run
    // while the relay check resolves in parallel). C2 holds — the agent's
    // attach goes THROUGH the relay, which only answers once ensure resolves.
    if (browserTabs.get().length === 0) addTab(HOME_URL)
    // Restore the profile the user picked before the last restart. The atom
    // is shared with AgentBrowserHost (mounted at app root), so this is a
    // cached, idempotent read — never a second storage hit or a second write.
    void loadBrowserViewport()
    void ensureBrowserRelay().finally(() => {
      if (cancelled) return
      setBooting(false)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // BUG-118 (BH-000093): a relay that failed at mount left the error branch
  // below as a dead end — no path back short of leaving the screen. Retry
  // re-runs the exact boot dance.
  const retryBoot = useCallback(() => {
    setBooting(true)
    void ensureBrowserRelay().finally(() => setBooting(false))
  }, [])

  const syncLiveUrlsToTabs = useCallback(() => {
    for (const tab of browserTabs.get()) {
      const live = liveUrls.current[tab.id]
      const keepLive = live && live !== 'about:blank' && live !== tab.url
      updateTab(tab.id, keepLive ? { url: live, ready: false } : { ready: false })
    }
  }, [])

  // Android WebView preserves user pinch-zoom and pageScale across in-place
  // reload(), and toggling useWideViewPort off on Phone after an emulated
  // preset leaves Phone zoomed in. Keying TabPage on viewportKey gives each
  // preset/mode a fresh WebView so zoom never leaks across sizes, and
  // targetRemap re-binds each tab to its new DevTools target id.
  useEffect(() => {
    const prev = appliedViewport.current
    appliedViewport.current = viewportKey
    if (!prev || prev === viewportKey) return
    syncLiveUrlsToTabs()
    targetRemap.current?.arm()
    return () => targetRemap.current?.stop()
  }, [viewportKey, syncLiveUrlsToTabs])

  // BUG-118: returning to the foreground re-evaluates a known-bad relay —
  // a relay that died while backgrounded (or was stopped in a prior app
  // state) gets one fresh ensure instead of a stale error screen.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') return
      const cur = relayStatus.get()
      if (booting || !cur || cur.running) return
      retryBoot()
    })
    return () => sub.remove()
  }, [booting, retryBoot])

  const active = tabs.find((t) => t.id === activeId) ?? null

  // The quick task's prompt names ONE tab, while the relay's browser tools
  // follow the ACTIVE tab. If the user switches/closes that tab, stop instead
  // of letting the agent edit a different page than the task asked about.
  useEffect(() => {
    if (!task || !activeId || task.tabId === activeId) return
    if (task.status === 'starting' || task.status === 'running') {
      void stopBrowserTask()
    }
  }, [activeId, task])

  // ── Load progress (Chrome-style 2dp bar under the URL row) ───────────────
  const loadProgress = useSharedValue(0)
  const barVisible = useSharedValue(0)
  // Mockup: the track is always there and the accent fill sits at 100% when
  // idle. Real load events drive the width while a page is in flight; the
  // pass-through/fade values below are unchanged from the speed pass.
  const barStyle = useAnimatedStyle(() => ({
    width: `${Math.round((barVisible.value > 0 ? Math.max(loadProgress.value, 0.08) : 1) * 100)}%`,
  }))
  const resetProgress = useCallback(() => {
    loadProgress.value = 0
    barVisible.value = 0
    // Stable shared-value refs (never re-identity) — listed for the linter.
  }, [loadProgress, barVisible])
  const onProgressEvent = useCallback(
    (tabId: string, raw: number) => {
      // Only the tab the user is LOOKING at drives the bar (the agent can be
      // driving a background tab). Store read at event time, not render time.
      if (tabId !== activeTabId.get()) return
      const p = raw > 1 ? raw / 100 : raw // tolerate both 0..1 and 0..100
      if (p >= 1) {
        loadProgress.value = 1
        barVisible.value = withTiming(0, { duration: 200 })
        loadProgress.value = withDelay(220, withTiming(0, { duration: 16 }))
      } else if (p > 0) {
        barVisible.value = 1
        loadProgress.value = Math.max(p, 0.08)
      }
    },
    [loadProgress, barVisible],
  )

  const syncNavFlags = useCallback((tabId: string) => {
    const f = navFlags.current[tabId]
    setCanBack(!!f?.canGoBack)
    setCanFwd(!!f?.canGoForward)
  }, [])

  const onNavState = useCallback(
    (tabId: string, nav: WebViewNavigation) => {
      const url = nav.url ?? ''
      // One-shot return trip (openInBrowser's TabWatch, e.g. an OAuth sign-in
      // callback): the watcher closed the tab and sent the user back — skip
      // this tab's store updates for that navigation.
      if (url && checkTabWatch(tabId, url)) return
      if (url) liveUrls.current[tabId] = url
      navFlags.current[tabId] = { canGoBack: nav.canGoBack, canGoForward: nav.canGoForward }
      if (tabId === activeTabId.get()) syncNavFlags(tabId)
      updateTab(tabId, {
        title: nav.title?.slice(0, 80) || url,
        ready: nav.loading === false,
      })
      // The relay's filter keys on the LIVE url, not the requested one.
      if (tabId === activeTabId.get() && url) syncActiveUrl(url)
    },
    [syncNavFlags],
  )

  const submitUrl = useCallback(
    (next0: string) => {
      if (!active) return
      let next = next0.trim()
      if (!next) return
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
      if (!/^https?:\/\//i.test(next)) {
        next = next.includes('.') && !next.includes(' ')
          ? `https://${next}`
          : `https://www.google.com/search?q=${encodeURIComponent(next)}`
      }
      liveUrls.current[active.id] = next
      updateTab(active.id, { url: next, ready: false })
    },
    [active],
  )

  // Speed pass: reload runs on the LIVE WebView instance. The old key-bump
  // remount recreated the renderer (fresh DevTools target id → agent attach
  // churn) AND reloaded the originally-REQUESTED url, not the live one.
  const reload = useCallback(() => {
    if (!active) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    wvRefs.current[active.id]?.reload()
    updateTab(active.id, { ready: false })
  }, [active])

  const pageBack = useCallback(() => {
    const a = activeTabId.get()
    if (!a || !navFlags.current[a]?.canGoBack) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    wvRefs.current[a]?.goBack()
  }, [])

  const pageFwd = useCallback(() => {
    const a = activeTabId.get()
    if (!a || !navFlags.current[a]?.canGoForward) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    wvRefs.current[a]?.goForward()
  }, [])

  // Native pass: hardware Back = close Ask row → page back → (else) leave
  // the screen to the OS. Sidebar's drawer handler registers only while the
  // drawer is OPEN (Sidebar.tsx) — last-added runs first — so an open drawer
  // still wins back-press without any coordination here.
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (askOpen) {
        setAskOpen(false)
        return true
      }
      const a = activeTabId.get()
      if (a && navFlags.current[a]?.canGoBack) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
        wvRefs.current[a]?.goBack()
        return true
      }
      return false
    })
    return () => sub.remove()
  }, [askOpen])

  const openTab = useCallback((id: string) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    switchTab(id)
    resetProgress()
    syncNavFlags(id)
    const live = liveUrls.current[id]
    if (live) syncActiveUrl(live)
  }, [resetProgress, syncNavFlags])

  const newTab = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    addTab(HOME_URL)
  }, [])

  const chooseViewport = useCallback((id: BrowserViewportId) => {
    void Haptics.selectionAsync()
    setViewportOpen(false)
    if (id === browserViewportAtom.get() && fitToWindow) return
    syncLiveUrlsToTabs()
    setFitToWindow(true)
    void selectBrowserViewport(id)
  }, [fitToWindow, syncLiveUrlsToTabs])

  const toggleFitMode = useCallback(() => {
    void Haptics.selectionAsync()
    syncLiveUrlsToTabs()
    setFitToWindow((value) => !value)
  }, [syncLiveUrlsToTabs])

  const removeTab = useCallback((id: string) => {
    void Haptics.selectionAsync()
    delete liveUrls.current[id]
    delete navFlags.current[id]
    delete wvRefs.current[id]
    tabHandlers.current.delete(id)
    closeTab(id)
  }, [])

  const askMoch = useCallback(
    (task0: string) => {
      const task = task0.trim()
      if (!active || !task) return
      const url = liveUrls.current[active.id] ?? active.url
      const title = active.title || url
      setAskOpen(false)
      // Background quick task: createSession + a pinned sendPrompt. This never
      // touches the active chat, the share inbox, or navigation — the user
      // stays on THIS page while the agent drives the same tab.
      void startBrowserTask(task, { id: active.id, url, title }).catch(() => {})
    },
    [active],
  )

  // ── Stable per-tab handlers (memo boundary for the pool) ────────────────
  // Created once per tab id: TabPage's React.memo then skips re-renders for
  // store ticks and keystrokes that don't touch THIS tab (C1 untouched — the
  // WebView element, its key and its mount behavior are byte-identical).
  const getHandlers = useCallback(
    (tabId: string): TabPageHandlers => {
      let h = tabHandlers.current.get(tabId)
      if (!h) {
        h = {
          onNav: (nav) => onNavState(tabId, nav),
          onLoaded: () => {
            updateTab(tabId, { ready: true })
            // Event-driven target re-map (RC-2): a fresh renderer (reload,
            // crash remount, agent-opened tab) registers its DevTools target
            // HERE — whenever it actually commits a load, not at a magic
            // setTimeout that can fire too early on slow devices. The direct
            // refresh keeps RC-2's self-healing for a tab with NO id yet;
            // the driver re-arms the bounded retry for STALE ids after a
            // profile reload / crash remount.
            if (!browserTabs.get().find((t) => t.id === tabId)?.targetId) {
              void refreshTabTargetIds(true)
            }
            targetRemap.current?.loadEnd()
          },
          onGone: () => {
            setRenderKeys((cur) => ({ ...cur, [tabId]: (cur[tabId] ?? 0) + 1 }))
            // BUG-136: the remounted WebView gets a NEW DevTools target id —
            // arm the same bounded retry; the remount's load end re-arms it.
            targetRemap.current?.arm()
          },
          onProgress: (raw) => onProgressEvent(tabId, raw),
          register: (w) => {
            if (w) wvRefs.current[tabId] = w
            else delete wvRefs.current[tabId]
          },
        }
        tabHandlers.current.set(tabId, h)
      }
      return h
    },
    [onNavState, onProgressEvent],
  )

  const relayBad = status && !status.running

  // The WebView pool. In Fit-to-window emulated mode it waits until the frame
  // has a real measured size so the first document loads pinned to the fit
  // scale (so no pinch-zoom in Fit; Phone and Actual size keep it), and the
  // in-page script re-pins when the frame width changes, so the page is not
  // reloaded. Keyed on viewportKey so each preset/fit switch starts with a
  // clean zoom level (no leftover pinch-zoom or wide-viewport scale from
  // another size).
  const pool =
    profileResponsive || !fitToWindow || deviceSize ? (
      tabs.map((tab) => (
        <TabPage
          key={`${tab.id}:${renderKeys[tab.id] ?? 0}:${viewportKey}`}
          url={tab.url}
          on={tab.id === activeId}
          h={getHandlers(tab.id)}
          userAgent={profile.userAgent}
          viewportJs={viewportJs}
          textZoom={profileResponsive ? undefined : 100}
        />
      ))
    ) : null

  return (
    <ScreenShell mode="flat">
      {/* Flat mode: the shell draws no bar, and the wrapper adds no top inset —
          the floating pill groups below own the top edge. No bottom inset
          either, so nothing fights the pool's kbPad (BUG-133's verified
          avoidance stays the single owner). */}
      <SafeAreaView style={s.safe} edges={[]}>
        <View style={s.root}>
          {/* Floating controls (SPEC-NEXT §5): sidebar pill at the start,
              Browser + Terminal pill group at the end. The highlighted icon is
              the state; the address pill sits underneath. */}
          <BrowserFloats />
          <View style={{ height: insets.top + 44 }} pointerEvents="none" />

          {/* TabChips strip — real tabs + the mockup's round "+" button. */}
          <View style={[s.tabStrip, { flexDirection: dir.row }]}>
            <ScrollView
              horizontal
              keyboardShouldPersistTaps="handled"
              showsHorizontalScrollIndicator={false}
              style={s.tabScroll}
              contentContainerStyle={[s.tabRow, { flexDirection: dir.row }]}
            >
              {tabs.map((tab) => (
                <TabChip
                  key={tab.id}
                  id={tab.id}
                  title={tab.title}
                  url={tab.url}
                  loading={tab.ready === false}
                  on={tab.id === activeId}
                  onOpen={openTab}
                  onClose={removeTab}
                />
              ))}
            </ScrollView>
            <Pressable
              style={s.newTab}
              onPress={newTab}
              accessibilityRole="button"
              accessibilityLabel={t('browser.newTab')}
            >
              <Icon name="add" size={13} color={C.text} />
            </Pressable>
          </View>

          {/* URL row (owns its draft — keystrokes stay off the pool) */}
          <UrlRow
            url={active ? liveUrls.current[active.id] ?? active.url : ''}
            canBack={canBack}
            canFwd={canFwd}
            askOpen={askOpen}
            onBack={pageBack}
            onFwd={pageFwd}
            onReload={reload}
            onSubmit={submitUrl}
            onAsk={() => setAskOpen((v) => !v)}
          />

          {/* Chrome-style load progress (active tab only); booting shows the
              mockup's 38% resting fill. */}
          <View style={s.progressTrack} pointerEvents="none">
            {booting ? (
              <View style={[s.progressFill, s.progressBoot]} />
            ) : (
              <Animated.View style={[s.progressFill, barStyle]} />
            )}
          </View>

          {/* Device toolbar — preset + exact dimensions + fit mode, like the
              responsive-device bar in desktop browsers. */}
          <View style={[s.viewportToolbar, { flexDirection: dir.row }]}>
            <ViewportChip
              id={profileId}
              open={viewportOpen}
              onPress={() => {
                void Haptics.selectionAsync()
                setViewportOpen(true)
              }}
            />
            <Txt size={10.5} weight="700" color={C.textDim} mono style={s.dimensions}>
              {profile.responsive ? t('browser.viewport.fluid') : `${profile.cssWidth} × ${profile.cssHeight}`}
            </Txt>
            <View style={s.toolbarSpacer} />
            {!profileResponsive ? (
              <Pressable
                onPress={toggleFitMode}
                style={({ pressed }) => [s.fitChip, { flexDirection: dir.row }, pressed && s.fitChipPressed]}
                accessibilityRole="button"
                accessibilityState={{ selected: fitToWindow }}
                accessibilityLabel={t(fitToWindow ? 'browser.viewport.fit' : 'browser.viewport.actual')}
              >
                <Icon name={fitToWindow ? 'scan-outline' : 'expand-outline'} size={12} color={C.textDim} />
                <Txt size={10} weight="600" color={C.textDim} numberOfLines={1}>
                  {t(fitToWindow ? 'browser.viewport.fit' : 'browser.viewport.actual')}
                </Txt>
                <Icon name="chevron-down" size={9} color={C.textFaint} />
              </Pressable>
            ) : null}
          </View>

          {askOpen && <AskRow onAsk={askMoch} />}
          {task ? <BrowserTaskStrip task={task} handoff={handoff} /> : null}

          {/* Viewport — boot/error card states OR the centered device frame.
              Every tab stays mounted at the same emulated dimensions; inactive
              surfaces are transparent but remain available to CDP. */}
          <Animated.View style={[s.viewport, kbPad]}>
            {booting ? (
              <Card style={s.stateCard}>
                <Txt size={13} weight="700" color={C.accent} center>
                  {t('browser.booting.title')}
                </Txt>
                <Txt size={11.5} color={C.textDim} center style={s.stateSub}>
                  {t('browser.booting.sub')}
                </Txt>
              </Card>
            ) : relayBad ? (
              <Card style={s.stateCard}>
                <Icon name="warning-outline" size={30} color={C.red} />
                <Txt size={13} weight="700" color={C.red} center style={s.stateSub}>
                  {t('browser.error.title')}
                </Txt>
                <Txt size={11.5} color={C.textDim} center style={s.stateSub} numberOfLines={3}>
                  {status?.lastError ?? t('browser.error.unknown')}
                </Txt>
                {/* BUG-118: tap-to-retry, the ScreenShell reconnect-control pattern. */}
                <PrimaryBtn
                  label={t('common.retry')}
                  onPress={retryBoot}
                  accessibilityLabel={t('common.retry')}
                  small
                  style={s.retryBtn}
                />
              </Card>
            ) : (
              <View style={s.frame}>
                {/* Measure the frame interior unconditionally so switching from
                    Phone to any emulated preset already has real dimensions,
                    and cold-starting on an emulated preset never deadlocks on
                    pool == null hiding the onLayout target. */}
                <View style={s.frameInner} onLayout={onStageLayout}>
                  {profileResponsive || fitToWindow ? (
                    /* Phone and Fit-to-window share the same View hierarchy so
                       switching presets updates the live WebViews in place
                       without unmounting tabs or losing in-page state. */
                    <View style={profileResponsive ? s.canvasStage : s.stage}>
                      {pool == null ? null : (
                        <View style={profileResponsive ? s.canvas : [s.device, deviceSize]}>
                          {pool}
                        </View>
                      )}
                    </View>
                  ) : (
                    /* Actual size: the device at 1:1, panned inside the card. */
                    <ScrollView
                      horizontal
                      nestedScrollEnabled
                      showsHorizontalScrollIndicator
                      style={s.canvasScroll}
                      contentContainerStyle={[
                        s.canvasHorizontalContent,
                        {
                          width: Math.max(stage.width, profile.cssWidth),
                          height: stage.height > 0 ? stage.height : undefined,
                        },
                      ]}
                    >
                      <ScrollView
                        nestedScrollEnabled
                        showsVerticalScrollIndicator
                        style={[
                          s.canvasScroll,
                          {
                            width: Math.max(stage.width, profile.cssWidth),
                            height: stage.height > 0 ? stage.height : undefined,
                          },
                        ]}
                        contentContainerStyle={[
                          s.canvasContent,
                          {
                            width: Math.max(stage.width, profile.cssWidth),
                            minHeight: Math.max(stage.resting || stage.height, profile.cssHeight),
                          },
                        ]}
                      >
                        <View style={[s.device, { width: profile.cssWidth, height: profile.cssHeight }]}>
                          {pool}
                        </View>
                      </ScrollView>
                    </ScrollView>
                  )}
                </View>
              </View>
            )}
          </Animated.View>
        </View>
      </SafeAreaView>
      {/* No TextInput in this sheet, so BUG-133's keyboard avoidance does not
          apply here. The pool's kbPad remains its single IME owner. */}
      <ViewportChooser
        visible={viewportOpen}
        selected={profileId}
        onSelect={chooseViewport}
        onClose={() => setViewportOpen(false)}
      />
    </ScreenShell>
  )
}

// ── Viewport selector — chip + native chooser ─────────────────────────────

const ViewportChip = memo(function ViewportChip({
  id,
  open,
  onPress,
}: {
  id: BrowserViewportId
  open: boolean
  onPress: () => void
}) {
  const s = useStyles(makeViewportS)
  const t = useT()
  const dir = useDir()
  const profile = getBrowserViewport(id)
  const label = t(profile.labelKey)
  const custom = profile.id !== 'mobile'
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        s.chip,
        { flexDirection: dir.row },
        custom && s.chipOn,
        pressed && s.chipPressed,
      ]}
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={t('browser.viewport.a11y', { label })}
    >
      <Icon name={profile.icon} size={12} color={custom ? C.onAccent : C.textDim} />
      <Txt size={10} weight="700" color={custom ? C.onAccent : C.textDim} numberOfLines={1} style={s.chipLabel}>
        {label}
      </Txt>
      <Icon name="chevron-down" size={9} color={custom ? C.onAccent : C.textFaint} />
    </Pressable>
  )
})

const ViewportChooser = memo(function ViewportChooser({
  visible,
  selected,
  onSelect,
  onClose,
}: {
  visible: boolean
  selected: BrowserViewportId
  onSelect: (id: BrowserViewportId) => void
  onClose: () => void
}) {
  const s = useStyles(makeViewportS)
  const t = useT()
  const dir = useDir()
  const insets = useSafeAreaInsets()
  if (!visible) return null
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={s.modalRoot}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: C.scrim }]}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('common.close')}
        />
        <View style={[s.sheet, { paddingBottom: Math.max(insets.bottom, 14) }]}>
          <SheetGrabber />
          <View style={[s.head, { flexDirection: dir.row }]}>
            <Icon name="resize-outline" size={16} color={C.accent} />
            <View style={s.headText}>
              <Txt size={13.5} weight="800" color={C.accent}>
                {t('browser.viewport.select')}
              </Txt>
              <Txt size={10.5} color={C.textDim} style={s.sub}>
                {t('browser.viewport.sub')}
              </Txt>
            </View>
            <Pressable
              hitSlop={8}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
              style={s.close}
            >
              <Icon name="close" size={16} color={C.textDim} />
            </Pressable>
          </View>
          <ScrollView style={s.list} keyboardShouldPersistTaps="handled">
            <View accessibilityRole="radiogroup" accessibilityLabel={t('browser.viewport.select')}>
              {BROWSER_VIEWPORT_PROFILES.map((p) => {
                const on = p.id === selected
                return (
                  <Pressable
                    key={p.id}
                    onPress={() => onSelect(p.id)}
                    style={({ pressed }) => [
                      s.row,
                      { flexDirection: dir.row },
                      on && s.rowOn,
                      pressed && s.rowPressed,
                    ]}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                    accessibilityLabel={t(p.labelKey) + '. ' + t(p.descKey)}
                  >
                    <View style={[s.rowIcon, on && s.rowIconOn]}>
                      <Icon name={p.icon} size={16} color={on ? C.onAccent : C.textDim} />
                    </View>
                    <View style={s.rowText}>
                      <View style={[{ flexDirection: dir.row }, s.rowTitleRow]}>
                        <Txt size={12} weight="700" color={on ? C.accent : C.text} numberOfLines={1}>
                          {t(p.labelKey)}
                        </Txt>
                        {on ? (
                          <Txt size={9.5} weight="700" color={C.accent}>
                            {t('browser.viewport.current')}
                          </Txt>
                        ) : null}
                      </View>
                      <Txt size={10} color={C.textFaint} numberOfLines={1}>
                        {t(p.descKey)}
                      </Txt>
                    </View>
                    {on ? <Icon name="checkmark" size={14} color={C.accent} /> : null}
                  </Pressable>
                )
              })}
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
})

// ── TabChip — memoized tab-strip chip (SPEED_REPORT A2-18 pattern) ──────────

const TabChip = memo(function TabChip({
  id,
  title,
  url,
  loading,
  on,
  onOpen,
  onClose,
}: {
  id: string
  title: string
  url: string
  loading: boolean
  on: boolean
  onOpen: (id: string) => void
  onClose: (id: string) => void
}) {
  const s = useStyles(makeTabS)
  const t = useT()
  const dir = useDir()
  return (
    <Pressable
      onPress={() => onOpen(id)}
      style={[s.tab, { flexDirection: dir.row }, on && s.tabOn]}
      accessibilityRole="tab"
      accessibilityState={{ selected: on }}
      accessibilityLabel={t('browser.tabLabel', { title: title || url })}
    >
      <Txt size={11} weight="700" color={on ? C.accent : C.textDim} numberOfLines={1} style={s.tabText}>
        {loading ? '… ' : ''}{title || url}
      </Txt>
      <Pressable
        hitSlop={8}
        onPress={() => onClose(id)}
        accessibilityRole="button"
        accessibilityLabel={t('browser.closeTab')}
      >
        <Icon name="close" size={10} color={on ? C.accent : C.textFaint} />
      </Pressable>
    </Pressable>
  )
})

// ── UrlRow — address bar + history controls (owns its draft state) ──────────

const UrlRow = memo(function UrlRow({
  url,
  canBack,
  canFwd,
  askOpen,
  onBack,
  onFwd,
  onReload,
  onSubmit,
  onAsk,
}: {
  url: string
  canBack: boolean
  canFwd: boolean
  askOpen: boolean
  onBack: () => void
  onFwd: () => void
  onReload: () => void
  onSubmit: (next: string) => void
  onAsk: () => void
}) {
  const s = useStyles(makeUrlRowS)
  const t = useT()
  const dir = useDir()
  const inputRef = useRef<TextInput>(null)
  const [draft, setDraft] = useState(url)
  const [focused, setFocused] = useState(false)
  // Re-seed only on EXTERNAL url changes (navigation) — typing never fights
  // the effect because the seed tracks what the effect last wrote.
  const seed = useRef(url)
  useEffect(() => {
    if (url !== seed.current) {
      seed.current = url
      setDraft(url)
    }
  }, [url])
  const submit = useCallback(() => {
    const next = draft.trim()
    if (!next) return
    onSubmit(next)
    inputRef.current?.blur()
  }, [draft, onSubmit])
  return (
    <View style={[s.urlRow, { flexDirection: dir.row }]}>
      <View style={[s.addrPill, { flexDirection: dir.row }, focused && s.addrPillFocused]}>
        <HeaderButton
          style={s.navBtn}
          onPress={onBack}
          disabled={!canBack}
          accessibilityLabel={t('browser.goBack')}
        >
          <Icon name={dir.icon.back} size={14} color={canBack ? C.text : C.textFaint} />
        </HeaderButton>
        {/* Forward appears only when the live tab actually has forward
            history (feature preserved, chrome quiet). */}
        {canFwd ? (
          <HeaderButton
            style={s.navBtn}
            onPress={onFwd}
            accessibilityLabel={t('browser.goForward')}
          >
            <Icon name={dir.icon.forward} size={14} color={C.text} />
          </HeaderButton>
        ) : null}
        <Icon name="lock" size={12} color={C.textFaint} />
        <TextInput
          ref={inputRef}
          style={s.urlInput}
          value={draft}
          onChangeText={(txt) => setDraft(txt)}
          onSubmitEditing={submit}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={t('browser.urlPlaceholder')}
          placeholderTextColor={C.textFaint}
          selectionColor={C.accent}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="go"
          selectTextOnFocus
          accessibilityLabel={t('browser.addressBar')}
        />
        {focused && draft.length > 0 && (
          <Pressable
            hitSlop={8}
            onPress={() => {
              setDraft('')
              inputRef.current?.focus()
            }}
            accessibilityRole="button"
            accessibilityLabel={t('browser.clearAddress')}
          >
            <Icon name="close" size={12} color={C.textFaint} />
          </Pressable>
        )}
        <HeaderButton style={s.navBtn} onPress={onReload} accessibilityLabel={t('browser.reload')}>
          <Icon name="refresh" size={13} color={C.text} />
        </HeaderButton>
      </View>
      <Pressable
        style={[s.askToggle, askOpen && s.askToggleOn]}
        onPress={onAsk}
        accessibilityRole="button"
        accessibilityState={{ expanded: askOpen }}
        accessibilityLabel={t('browser.askToggleA11y')}
      >
        <Txt size={10.5} weight="700" color={askOpen ? C.onAccent : C.accent} numberOfLines={1}>
          {t('browser.askToggle')}
        </Txt>
      </Pressable>
    </View>
  )
})

// ── AskRow — the "Ask Moch" composer row (owns its draft state) ─────────────

const AskRow = memo(function AskRow({ onAsk }: { onAsk: (task: string) => void }) {
  const s = useStyles(makeAskS)
  const t = useT()
  const dir = useDir()
  const [draft, setDraft] = useState('')
  const send = useCallback(() => {
    const task = draft.trim()
    if (!task) return
    onAsk(task)
    setDraft('')
  }, [draft, onAsk])
  return (
    <Elev style={[s.askRow, { flexDirection: dir.row }]}>
      <Field
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={send}
        placeholder={t('browser.askPlaceholder')}
        multiline
        style={s.askInput}
        wrapStyle={s.askInputWrap}
        accessibilityLabel={t('browser.askInputA11y')}
      />
      <RoundBtn
        icon="arrow-up"
        filled
        size={28}
        onPress={draft.trim() ? send : undefined}
        accessibilityLabel={t('browser.sendA11y')}
      />
    </Elev>
  )
})

// ── BrowserTaskStrip — background quick-task status (Ask Moch) ──────────────

const BrowserTaskStrip = memo(function BrowserTaskStrip({
  task,
  handoff,
}: {
  task: BrowserTaskState
  handoff: { reason: string } | null
}) {
  const s = useStyles(makeTaskS)
  const t = useT()
  const dir = useDir()
  const busy = task.status === 'starting' || task.status === 'running'
  const pending = !!handoff
  const label =
    pending && busy
      ? t('browser.task.handoff')
      : t(`browser.task.${task.status}`)
  const localError = task.errorKey ? t(task.errorKey) : task.error
  const dot =
    task.status === 'running'
      ? C.accent
      : task.status === 'done'
        ? C.green
        : task.status === 'failed'
          ? C.red
          : task.status === 'user'
            ? C.accent
            : C.textFaint
  return (
    <View style={s.taskWrap}>
      <View
        style={[s.taskline, { flexDirection: dir.row }, pending && busy && s.tasklineAlert]}
        accessibilityLabel={t('browser.task.status')}
      >
        <View style={[s.liveDot, { backgroundColor: dot }]} />
        <Txt
          size={10.5}
          mono
          color={task.status === 'failed' ? C.red : C.textDim}
          numberOfLines={1}
          style={s.taskLabel}
        >
          {label}
        </Txt>
        <View style={s.taskSpacer} />
        {busy ? (
          <>
            <Pressable
              hitSlop={8}
              onPress={() => void stopBrowserTask()}
              accessibilityRole="button"
              accessibilityLabel={t('browser.task.stop')}
            >
              <Txt size={10} mono color={C.accentText}>
                {t('browser.task.stop')}
              </Txt>
            </Pressable>
            <Pressable
              onPress={() => void takeoverBrowserTask()}
              style={[s.takeOver, pending && s.takeOverOn]}
              accessibilityRole="button"
              accessibilityLabel={t('browser.task.takeOver')}
            >
              <Txt size={10} weight="700" color={pending ? C.onAccent : C.accentText}>
                {t('browser.task.takeOver')}
              </Txt>
            </Pressable>
          </>
        ) : (
          <Pressable
            hitSlop={8}
            onPress={dismissBrowserTask}
            accessibilityRole="button"
            accessibilityLabel={t('browser.task.dismiss')}
          >
            <Icon name="close" size={11} color={C.textFaint} />
          </Pressable>
        )}
      </View>
      {localError ? (
        <Txt size={9.5} color={C.red} numberOfLines={2} style={s.taskError}>
          {localError}
        </Txt>
      ) : null}
    </View>
  )
})

// ── TabPage — one mounted WebView (C1 mechanics byte-identical) ─────────────

interface TabPageHandlers {
  onNav: (nav: WebViewNavigation) => void
  onLoaded: () => void
  onGone: () => void
  onProgress: (raw: number) => void
  register: (w: WVRef) => void
}

const TabPage = memo(function TabPage({
  url,
  on,
  h,
  userAgent,
  viewportJs,
  textZoom,
}: {
  url: string
  on: boolean
  h: TabPageHandlers
  userAgent: string
  viewportJs: string
  textZoom?: number
}) {
  const s = useStyles(makePoolS)
  const src = useMemo(() => ({ uri: url }), [url])
  return (
    <View
      style={[
        s.page,
        // Android WebViews are hardware surfaces: opacity alone does NOT hide
        // them, and a full-size inactive surface can paint stale frames over
        // the visible page (the bottom band / glitch). Only the active tab gets
        // the device dimensions; inactive tabs collapse to 1px and stay alive
        // for CDP.
        on ? s.pageFill : s.pageOff,
      ]}
      pointerEvents={on ? 'auto' : 'none'}
    >
      <WebView
        ref={h.register}
        source={src}
        // Keep useWideViewPort + loadWithOverviewMode enabled in every preset
        // (matching react-native-webview's default): Phone and Actual size pass
        // initial-scale=1 in their viewport meta and keep pinch-zoom, while Fit
        // mode pins the page scale to the fit scale (no pinch-zoom in Fit) and
        // the in-page script re-pins when the frame width changes, so the page
        // is not reloaded.
        scalesPageToFit
        webviewDebuggingEnabled
        setSupportMultipleWindows={false}
        onNavigationStateChange={h.onNav}
        onLoadEnd={h.onLoaded}
        onLoadProgress={(e) => h.onProgress(e.nativeEvent.progress)}
        onRenderProcessGone={h.onGone}
        userAgent={userAgent}
        {...(textZoom != null ? { textZoom } : {})}
        injectedJavaScriptBeforeContentLoaded={viewportJs || undefined}
        injectedJavaScriptBeforeContentLoadedForMainFrameOnly
        javaScriptEnabled
        domStorageEnabled
        thirdPartyCookiesEnabled
        allowFileAccess={false}
        pullToRefreshEnabled={false}
      />
    </View>
  )
})

/** Floating controls inside ScreenShell — must render as a child of the shell
 *  to read its openDrawer context. */
function BrowserFloats() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const shell = useScreenShell()
  return (
    <View
      style={[s.floats, { top: insets.top + 6, flexDirection: dir.row }]}
      pointerEvents="box-none"
    >
      <View style={[s.pgroup, { flexDirection: dir.row }]}>
        <Pressable
          onPress={() => shell?.openDrawer()}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel={t('chat.float.sidebar')}
          style={({ pressed }) => [s.pbtn, pressed && s.pressed]}
        >
          <Icon name="panel-left" size={19} color={C.text} />
        </Pressable>
      </View>
      <View style={[s.pgroup, { flexDirection: dir.row }]}>
        <Pressable
          onPress={() => router.navigate('/(tabs)/browser')}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel={t('chat.float.browser')}
          style={({ pressed }) => [s.pbtn, s.pbtnOn, pressed && s.pressed]}
        >
          <Icon name="globe" size={19} color={C.text} />
        </Pressable>
        <Pressable
          onPress={() => router.navigate('/(tabs)/terminal')}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel={t('chat.float.terminal')}
          style={({ pressed }) => [s.pbtn, pressed && s.pressed]}
        >
          <Icon name="square-terminal" size={19} color={C.textDim} />
        </Pressable>
      </View>
    </View>
  )
}

// ── Styles ──────────────────────────────────────────────────────────────────

const makeS = () =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: C.bg },
    root: { flex: 1 },
    // ── Floating controls (sidebar pill start, tool pill group end) ──────────
    floats: {
      position: 'absolute',
      start: 12,
      end: 12,
      zIndex: 4,
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    pgroup: {
      alignItems: 'center',
      gap: 3,
      padding: 3,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 999,
      backgroundColor: C.bgCard,
    },
    pbtn: {
      width: 30,
      height: 30,
      borderRadius: 15,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pbtnOn: { backgroundColor: C.bgWell },
    pressed: { opacity: 0.55 },
    // TabChips strip (mockup: 0 12 6, gap 5, centered; round 24px + at the end)
    tabStrip: {
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 12,
      paddingBottom: 6,
    },
    tabScroll: { flexGrow: 0, flexShrink: 1, minWidth: 0 },
    tabRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    newTab: {
      width: 24,
      height: 24,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.bgCard,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    // Load progress (mockup: 2px track, borderSoft, radius 99, margin 0 12 6)
    progressTrack: {
      height: 2,
      marginHorizontal: 12,
      marginBottom: 6,
      borderRadius: 99,
      backgroundColor: C.borderSoft,
      overflow: 'hidden',
    },
    progressFill: { height: 2, backgroundColor: C.accent },
    progressBoot: { width: '38%' },
    viewportToolbar: {
      minHeight: 32,
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 12,
      paddingBottom: 6,
    },
    dimensions: { fontVariant: ['tabular-nums'], flexShrink: 0 },
    toolbarSpacer: { flex: 1 },
    fitChip: {
      minHeight: 26,
      alignItems: 'center',
      gap: 5,
      paddingVertical: 4,
      paddingHorizontal: 8,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.bgCard,
      flexShrink: 0,
    },
    fitChipPressed: { borderColor: C.accent, opacity: 0.78 },
    // ScreenShell owns the top and bottom safe-area insets. minHeight:0 is
    // load-bearing: without it a flex child can refuse to shrink and the
    // WebView surface paints past the field (the band the user saw).
    viewport: { flex: 1, minHeight: 0, overflow: 'hidden', paddingTop: 2 },
    frameInner: { flex: 1, minHeight: 0 },
    canvasStage: {
      flex: 1,
      minHeight: 0,
      alignItems: 'stretch',
      justifyContent: 'flex-start',
      padding: 0,
      overflow: 'hidden',
    },
    canvas: {
      flex: 1,
      minHeight: 0,
      alignSelf: 'stretch',
      borderRadius: 0,
      borderWidth: 0,
      backgroundColor: C.bg,
      overflow: 'hidden',
    },
    frame: {
      flex: 1,
      minHeight: 0,
      marginHorizontal: 14,
      marginBottom: 10,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.bg,
      overflow: 'hidden',
    },
    // The quiet field the emulated device sits on.
    stage: {
      flex: 1,
      minHeight: 0,
      alignItems: 'center',
      justifyContent: 'center',
      padding: STAGE_INSET,
      overflow: 'hidden',
    },
    // The device itself. Its size IS the WebView's size; the page's overview
    // zoom fills it, so the frame edge and the page edge always coincide.
    device: {
      flexGrow: 0,
      flexShrink: 0,
      flexBasis: 'auto',
      alignSelf: 'auto',
      borderRadius: 12,
      borderWidth: DEVICE_BORDER,
      borderColor: C.border,
      backgroundColor: C.bgCard,
      overflow: 'hidden',
    },
    canvasScroll: { flex: 1, minHeight: 0 },
    canvasHorizontalContent: { flexGrow: 1, flexShrink: 0, alignItems: 'stretch', justifyContent: 'center' },
    canvasContent: { flexGrow: 1, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
    stateCard: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 36,
      paddingHorizontal: 16,
      marginHorizontal: 14,
      marginTop: 8,
    },
    stateSub: { marginTop: 4 },
    retryBtn: { marginTop: 14, paddingHorizontal: 16 },
  })

const makeViewportS = () =>
  StyleSheet.create({
    // Tab-strip chip: same 24-ish height as "+" so the mockup row stays put.
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingVertical: 4,
      paddingHorizontal: 8,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.bgCard,
      flexShrink: 0,
    },
    chipOn: { borderColor: C.accent, backgroundColor: C.accent },
    chipLabel: { maxWidth: 62 },
    chipPressed: { opacity: 0.72 },
    // Chooser: the repo's bottom-sheet vocabulary (grabber + hairline card).
    modalRoot: { flex: 1, justifyContent: 'flex-end' },
    sheet: {
      backgroundColor: C.bgCard,
      borderTopLeftRadius: 18,
      borderTopRightRadius: 18,
      borderWidth: 1,
      borderColor: C.border,
      paddingHorizontal: 14,
      paddingTop: 8,
      gap: 4,
    },
    head: { alignItems: 'flex-start', gap: 9, paddingVertical: 8 },
    headText: { flex: 1, minWidth: 0, gap: 3 },
    sub: { lineHeight: 14 },
    close: { padding: 4 },
    list: { maxHeight: 360 },
    row: {
      alignItems: 'center',
      gap: 10,
      minHeight: 48,
      paddingVertical: 7,
      paddingHorizontal: 8,
      marginBottom: 6,
      borderRadius: 11,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.inputBg,
    },
    rowOn: { borderColor: C.accent, backgroundColor: C.accentSoft },
    rowPressed: { opacity: 0.72 },
    rowIcon: {
      width: 30,
      height: 30,
      borderRadius: 9,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: C.bgElev,
    },
    rowIconOn: { backgroundColor: C.accent },
    rowText: { flex: 1, minWidth: 0, gap: 2 },
    rowTitleRow: { alignItems: 'center', gap: 6 },
  })

const makeTabS = () =>
  StyleSheet.create({
    tab: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      maxWidth: 170,
      paddingVertical: 4,
      paddingHorizontal: 10,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.bgCard,
    },
    tabOn: { backgroundColor: C.accentSoft, borderColor: C.accent },
    tabText: { maxWidth: 120 },
  })

const makeUrlRowS = () =>
  StyleSheet.create({
    // Mockup: 0 12 6, gap 5, centered row.
    urlRow: {
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 12,
      paddingBottom: 6,
    },
    // shell-icon-btn at 24px inside the pill.
    navBtn: { width: 24, height: 24, borderRadius: 12 },
    // Address pill (showcase #browser/page): card surface, 36 high, radius 999,
    // lock icon, mono URL and the reload action.
    addrPill: {
      flex: 1,
      minWidth: 0,
      alignItems: 'center',
      gap: 4,
      height: 36,
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 999,
      paddingHorizontal: 6,
    },
    addrPillFocused: { borderColor: C.accent },
    urlInput: {
      flex: 1,
      minWidth: 0,
      padding: 0,
      color: C.text,
      fontSize: 11,
      fontFamily: Platform.select({ android: 'monospace', ios: 'Menlo', default: 'monospace' }),
      writingDirection: 'ltr',
      textAlign: 'left',
    },
    // "Ask Moch" toggle: accent border; accent bg when open.
    askToggle: {
      borderWidth: 1,
      borderColor: C.accentLine,
      backgroundColor: C.accentSoft,
      borderRadius: 999,
      paddingVertical: 6,
      paddingHorizontal: 9,
      flexShrink: 0,
    },
    askToggleOn: { backgroundColor: C.accent },
  })

const makeAskS = () =>
  StyleSheet.create({
    // Mockup: margin 0 12 8, padding 7, bgElev, accent border, radius 11.
    askRow: {
      marginHorizontal: 12,
      marginBottom: 8,
      padding: 7,
      borderColor: C.accent,
      borderRadius: 11,
      alignItems: 'center',
      gap: 6,
    },
    askInputWrap: { flex: 1, borderRadius: 11 },
    askInput: {
      minHeight: 28,
      maxHeight: 110,
      fontSize: 11.5,
      paddingVertical: 5,
      paddingHorizontal: 8,
    },
  })

const makeTaskS = () =>
  StyleSheet.create({
    // Showcase taskline: an inline mono pill with a live dot and Stop.
    taskWrap: { marginHorizontal: 12, marginBottom: 8, gap: 4 },
    taskline: {
      alignSelf: 'stretch',
      alignItems: 'center',
      gap: 6,
      minHeight: 28,
      paddingVertical: 4,
      paddingHorizontal: 9,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.bgCard,
    },
    tasklineAlert: { borderColor: C.accentLine, backgroundColor: C.accentSoft },
    liveDot: { width: 8, height: 8, borderRadius: 4, flexShrink: 0 },
    taskLabel: { flexShrink: 1, minWidth: 0 },
    taskSpacer: { flex: 1 },
    takeOver: {
      borderRadius: 999,
      borderWidth: 1,
      borderColor: C.accentLine,
      backgroundColor: C.accentSoft,
      paddingVertical: 3,
      paddingHorizontal: 8,
    },
    takeOverOn: { backgroundColor: C.accent, borderColor: C.accent },
    taskError: { paddingHorizontal: 9 },
  })

const makePoolS = () =>
  StyleSheet.create({
    page: { position: 'absolute', backgroundColor: C.bg },
    pageFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
    pageOff: {
      width: 1,
      height: 1,
      opacity: 0,
      top: 0,
      left: 0,
      overflow: 'hidden',
    },
  })
