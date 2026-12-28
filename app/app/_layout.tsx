import React, { useCallback, useEffect, useState } from 'react'
import { Stack, router, usePathname } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { KeyboardProvider } from 'react-native-keyboard-controller'
import { View, Text, Pressable, StyleSheet, AppState, Modal } from 'react-native'
import { useStore } from '@nanostores/react'
import * as Clipboard from 'expo-clipboard'
import * as Linking from 'expo-linking'
import * as SplashScreen from 'expo-splash-screen'
import * as Font from 'expo-font'
import { initPush, registerPushIfGranted, dismissMochNotifications, lastNotificationResponse, onNotificationResponse, clearLastNotificationResponse, type NotificationTarget } from '../src/lib/push'
import { log, logText } from '../src/lib/log'
import { AnimatedSplash } from '../src/components/AnimatedSplash'
import { AlertDialogHost, showAlert } from '../src/components/AlertDialog'
import { SessionToasts } from '../src/components/SessionToasts'
import { BrowserHandoffPrompt } from '../src/components/BrowserHandoffPrompt'
import { MobileHandoffPrompt } from '../src/components/MobileHandoffPrompt'
import { MobilePttController } from '../src/components/MobilePttController'
import { Spinner } from '../src/components/ui'
import {
  isConnected as isConnectedAtom, connectionState, loadSavedConfig,
  connectThisPhone, gatewayError, retryNow, reconnectAttempt, retryPending, onForeground,
  onDialConfig, everConnected, embeddedBootPending,
} from '../src/lib/gateway'
import { loadSessions, refreshRunningSessions } from '../src/lib/sessionList'
import { refreshRunningAutomations } from '../src/lib/automationsState'
import { hookChatEvents, loadOutbox, switchToSession } from '../src/lib/chat'
import { loadAttention, pendingOpenStoredId, requestOpenSession } from '../src/lib/attention'
import { flushDrafts, loadDrafts } from '../src/lib/drafts'
import { flushSendQueue, loadSendQueue } from '../src/lib/sendQueue'
import { initShareIn, deliverSharedNow, shareInInbox } from '../src/lib/shareIn'
import { loadLocale, tr, useDir, useT } from '../src/lib/strings'
import { linkToast } from '../src/lib/linkToast'
import { AgentBrowserHost } from '../src/components/AgentBrowserHost'
import { syncBackendIdentity } from '../src/lib/backendIdentity'
import { initListCaches } from '../src/lib/listCaches'
import { initMcpCache } from '../src/lib/mcpState'
import { loadLocalOcProjects } from '../src/lib/workspace'
import { pruneRelayMedia } from '../src/lib/mediaCache'
import { C, loadTheme, themeAppearance, useStyles } from '../src/lib/theme'
import { initThemeAgentBridge } from '../src/lib/themeAgent'
import { loadActiveBot } from '../src/lib/fleet'
import { loadThinker, thinkerAtom } from '../src/lib/thinker'
import { hasNativeOpencodeEnsure } from '../src/lib/mochiRuntime'
import { ocEnsureServer } from '../src/lib/opencodeClient'
import { loadOnboarded, onboardedAtom } from '../src/lib/aboutMe'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

// Keep the native splash up until the animated overlay is committed on top
// of the app — global scope, un-awaited, per the SDK 57 docs.
SplashScreen.preventAutoHideAsync().catch(() => {})

/** GH #109: the pairing/deep-link toast — tap-dismissable (it used to be a
 * passive View nothing could remove), one component for both root branches. */
function LinkToast({ msg, onDismiss }: { msg: string; onDismiss: () => void }) {
  const s = useStyles(makeS)
  const t = useT()
  return (
    <Pressable
      style={({ pressed }) => [s.toast, pressed && s.pressed]}
      onPress={onDismiss}
      accessibilityRole="button"
      accessibilityLabel={t('setup.link.dismiss')}
    >
      <Text style={s.toastText}>{msg}</Text>
    </Pressable>
  )
}

export default function RootLayout() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const insets = useSafeAreaInsets()
  const state = useStore(connectionState)
  const attempt = useStore(reconnectAttempt)
  const retryArmed = useStore(retryPending)
  const bootPending = useStore(embeddedBootPending)
  const online = useStore(isConnectedAtom)
  const thinker = useStore(thinkerAtom)
  const appearance = useStore(themeAppearance)
  const barStyle = appearance === 'light' ? 'dark' : 'light'
  const ocMode = thinker === 'opencode'
  // BUGFIX (launch crash: "Rendered more hooks than the previous render"):
  // this subscription MUST run on every render. It used to sit below the
  // `if (!cfg)` early return, so the first render (saved config still
  // loading, cfg === null) skipped it — and the moment connConfig
  // hydrated, the next render ran one hook MORE than the last → fatal
  // React invariant, app dead at cold open for every paired user.
  const everOpen = useStore(everConnected)
  const pathname = usePathname()
  const [linkMsg, setLinkMsg] = useState<string | null>(null)
  const pendingOpen = useStore(pendingOpenStoredId)
  const sharedIn = useStore(shareInInbox)
  const [splashGone, setSplashGone] = useState(false)
  const [fontsReady, setFontsReady] = useState(false)
  // Returning users skip the ~3.6s brand animation: the native splash hands
  // straight off to the app. Only a first run (not yet onboarded) plays it.
  const [returningUser, setReturningUser] = useState(false)
  // Rendered as the stable last sibling of the layout, so nothing ever
  // remounts it mid-animation.
  const splash = !splashGone && !returningUser ? <AnimatedSplash onDone={() => setSplashGone(true)} /> : null


  useEffect(() => {
    // Load the six named static fonts BEFORE anything renders, then drop the
    // native splash. The splash wait above already keeps the native splash up
    // from module scope; this extends it until Font.loadAsync resolves so no
    // screen paints with a fallback face.
    void (async () => {
      try {
        await Font.loadAsync({
          Inter_400Regular: require('../assets/fonts/Inter_400Regular.ttf'),
          Inter_500Medium: require('../assets/fonts/Inter_500Medium.ttf'),
          Inter_600SemiBold: require('../assets/fonts/Inter_600SemiBold.ttf'),
          Inter_700Bold: require('../assets/fonts/Inter_700Bold.ttf'),
          JetBrainsMono_400Regular: require('../assets/fonts/JetBrainsMono_400Regular.ttf'),
          JetBrainsMono_500Medium: require('../assets/fonts/JetBrainsMono_500Medium.ttf'),
          Lora_400Regular: require('../assets/fonts/Lora_400Regular.ttf'),
          Lora_500Medium: require('../assets/fonts/Lora_500Medium.ttf'),
          Lora_600SemiBold: require('../assets/fonts/Lora_600SemiBold.ttf'),
          Lora_700Bold: require('../assets/fonts/Lora_700Bold.ttf'),
          SpaceGrotesk_400Regular: require('../assets/fonts/SpaceGrotesk_400Regular.ttf'),
          SpaceGrotesk_500Medium: require('../assets/fonts/SpaceGrotesk_500Medium.ttf'),
          SpaceGrotesk_600SemiBold: require('../assets/fonts/SpaceGrotesk_600SemiBold.ttf'),
          SpaceGrotesk_700Bold: require('../assets/fonts/SpaceGrotesk_700Bold.ttf'),
          FiraCode_400Regular: require('../assets/fonts/FiraCode_400Regular.ttf'),
          FiraCode_500Medium: require('../assets/fonts/FiraCode_500Medium.ttf'),
        })
      } catch {}
      // Resolved before the first commit, so the splash decision is final on
      // frame one (a few-ms AsyncStorage read).
      try {
        await loadOnboarded()
        setReturningUser(onboardedAtom.get())
      } catch {}
      setFontsReady(true)
      // First commit has the overlay (a pixel-match of the native splash) on
      // top — safe to drop the native one now. iOS gets the fade; web no-ops.
      try {
        SplashScreen.setOptions({ fade: true, duration: 300 })
        SplashScreen.hide()
      } catch {}
    })()
    hookChatEvents()
    // Every dial re-checks the backend identity (re-pair via deep link,
    // saved-server switch, reconnect). The boot path below additionally
    // syncs BEFORE the cache loaders run, so a first boot against a newly
    // paired machine can't hydrate the previous machine's caches.
    const offDial = onDialConfig(syncBackendIdentity)
    void loadTheme()
    initThemeAgentBridge()
    void loadActiveBot()
    const thinkerReady = loadThinker()
    void loadOnboarded()
    // Captured, not fired-and-forgotten: the boot IIFE below awaits this
    // BEFORE its first dial. initPush restores the saved push token into the
    // atom, and dial→wsUrl() reads it — without the await, the first dial of
    // a launch can race ahead of the restore and carry no &push=.
    const pushReady = initPush()
    // Remote push, SILENT at boot: returning users (permission already
    // granted) re-register their token on the next dial; fresh installs are
    // asked on their FIRST MESSAGE instead (armPushOnFirstSend in chat.ts) —
    // never a cold-app permission demand.
    let tokenKicked = false
    // No self-unsubscribe inside: nanostores fires the listener synchronously
    // on subscribe, and a remount while already connected (Fast Refresh)
    // would call `offToken` before the const is initialized. The flag makes
    // later firings no-ops instead.
    const offToken = isConnectedAtom.subscribe((online) => {
      if (!online || tokenKicked) return
      tokenKicked = true
      void registerPushIfGranted()
    })
    // The app starts in hand — knocks still sitting in the tray from the last
    // session are stale (push.ts sweeps only ours).
    void dismissMochNotifications()
    // Cold-start relay-media prune (>7 days, then oldest-first past 200 MB) —
    // background, one-shot, and images are expo-image's cache's business.
    void pruneRelayMedia()
    let cancelled = false
    ;(async () => {
      await pushReady // token restored before the first dial's wsUrl() runs
      await thinkerReady
      // Local-only (2026-11-15): the agent is the embedded runtime on this
      // phone. A remote-era config may still be on disk; it is never dialed —
      // `connectThisPhone` always targets the loopback gateway. The cache
      // fingerprint still scopes device state to this backend before hydrate.
      void loadOutbox()
      void loadDrafts()
      void loadSendQueue()
      void loadAttention()
      const saved = await loadSavedConfig().catch(() => null)
      if (saved) {
        try { await syncBackendIdentity(saved) } catch {}
      }
      if (cancelled) return
      // Hydrate the project + chat lists from the last snapshot — AFTER the
      // identity sync (a foreign backend's rows must never hydrate) and
      // without delaying the dial. The gateway's own fetch corrects whatever
      // is stale once it is up.
      void initListCaches()
      void initMcpCache()
      // OpenCode mode owns its own native server path and deliberately does
      // not boot the Hermes gateway (Application.onCreate checks the native
      // thinker pref). Waiting on connectThisPhone here would only show a
      // stuck "Starting your agent" banner for the Hermes runtime we skipped.
      if (thinkerAtom.get() !== 'opencode') {
        try {
          await connectThisPhone()
        } catch (e) {
          // dial() has already put the reason on gatewayError (which the chat
          // banner renders); log it too so a boot failure is diagnosable instead
          // of a silent, permanent "Starting your agent…".
          console.warn('[boot] on-phone agent did not connect:', e instanceof Error ? e.message : String(e))
        }
      } else {
        await loadLocalOcProjects()
      }
    })()

    const handleUrl = async (url: string | null) => {
      // GH #109: a NEW link retires whatever toast the previous one left —
      // linkMsg used to be write-only, so an old failure stuck on screen
      // through every later successful pair.
      setLinkMsg((m) => linkToast(m, { type: 'reset' }))
      if (!url || !url.startsWith('hermes://')) return
      // In-app routes (knock taps land here — see CronKnockNotifier).
      if (url.startsWith('hermes://automations')) {
        router.push('/(tabs)/automations')
        return
      }
      if (url.startsWith('hermes://chat')) {
        router.push('/(tabs)/chat')
        return
      }
      // Local-only build: `hermes://connect` pairing links are retired. Any
      // other hermes:// link is an in-app route (handled above); an old
      // pairing link gets one honest toast instead of silently nothing.
      setLinkMsg((m) =>
        linkToast(m, {
          type: 'error',
          message: tr('setup.link.pairingGone'),
        }))
    }
    void Linking.getInitialURL().then((u) => { if (!cancelled && u) void handleUrl(u) })
    const sub = Linking.addEventListener('url', (ev) => { void handleUrl(ev.url) })

    const appSub = AppState.addEventListener('change', (s) => {
      if (s === 'active') {
        onForeground()
        // Back in hand — tray knocks we sent while the user was away are
        // stale now that the chat surface is reachable again.
        void dismissMochNotifications()
        // A share received while backgrounded may have missed the native
        // event (the process was suspended) — re-pull on foreground.
        deliverSharedNow()
      } else if (s === 'background') {
        // BUG-035: the queue/draft writes are debounced ~400ms and Android
        // can freeze the process right after backgrounding with no further
        // JS callback — a just-typed draft or just-queued message would be
        // lost. Flush the pending writes NOW, while there's still a tick.
        void flushSendQueue().catch(() => {})
        void flushDrafts().catch(() => {})
      }
    })

    // BUG-055: ONE centralized 60s poller for the whole app — the per-shell
    // intervals scaled with mounted tabs (up to ~7 pollers, since
    // expo-router tabs stay mounted after first visit).
    const pollId = setInterval(() => {
      if (isConnectedAtom.get()) {
        void loadSessions()
        // BUG-131 (client half): the gateway-running overlay rides the same
        // 60s poll — session.active_list is what surfaces turns running in
        // sessions this app instance never opened.
        void refreshRunningSessions()
        void refreshRunningAutomations()
      }
    }, 60_000)

    // "Ask Moch" share target: cold-start pull (a share captured in
    // MainActivity.onCreate) + the MochShareIn nudge. Routing happens in the
    // sharedIn effect below (and per-pull via the callback) so a share always
    // lands the user on the composer, however it was delivered.
    const routeToChat = () => { try { router.navigate('/(tabs)/chat') } catch {} }
    const offShare = initShareIn(routeToChat)

    // BUG-116: apply the stored EN/AR choice at boot. Nothing called
    // loadLocale() before, so even a saved preference was ignored and the
    // Arabic catalog could never be selected.
    void loadLocale()

    // Notification tap → the chat it is about (covers killed-state launch
    // too). Routed through push.ts so expo-notifications is never in this
    // file's static import graph — see the note in push.ts.
    const openFromNotification = (t: NotificationTarget) => {
      try { router.navigate('/(tabs)/chat') } catch {}
      if (t.storedId) requestOpenSession(t.storedId)
    }
    void lastNotificationResponse().then((r) => {
      if (cancelled || !r) return
      openFromNotification(r)
      // Consume the replayed tap so the next normal launch doesn't re-route.
      void clearLastNotificationResponse()
    })
    const removeNotifSub = onNotificationResponse(openFromNotification)

    return () => {
      cancelled = true
      offDial()
      offToken()
      sub.remove()
      appSub.remove()
      clearInterval(pollId)
      offShare()
      removeNotifSub?.()
    }
  }, [])

  // Consume a deep-link target (toast tap / notification tap) once the
  // gateway is connected — switching needs a live RPC. Stale targets (the
  // connection never came up within a minute) are dropped so an old tap
  // can't yank the user out of a chat much later.
  // OpenCode auto-start at boot: the model list and the thinker chip need
  // the server before any message exists — a fresh launch used to leave it
  // down until the first send, so the picker opened empty. Idempotent on
  // the python side (health check first) and re-fires on reconnect;
  // failures stay silent here because the picker and the send path both
  // re-ensure on demand (and surface the real error if that fails too).
  useEffect(() => {
    if (thinker !== 'opencode') return
    void loadLocalOcProjects()
    if (!online && !hasNativeOpencodeEnsure()) return
    void ocEnsureServer().catch(() => {})
  }, [online, thinker])

  useEffect(() => {
    if (!pendingOpen || !online) return
    pendingOpenStoredId.set(null)
    if (Date.now() - pendingOpen.at > 60_000) {
      // BUG-029: a stale tap used to be dropped SILENTLY — the user tapped a
      // notification and nothing happened, with no hint why.
      setLinkMsg((m) =>
        linkToast(m, {
          type: 'error',
          message: tr('setup.link.staleChat'),
        }))
      return
    }
    try { router.navigate('/(tabs)/chat') } catch {}
    void switchToSession(pendingOpen.storedId).catch(() => {})
  }, [pendingOpen, online, router])

  // A share waiting in the inbox routes to the chat tab whose composer will
  // consume it (chat.tsx). Covers every delivery path: cold-start pull,
  // event nudge, foreground re-pull.
  useEffect(() => {
    if (!sharedIn) return
    try { router.navigate('/(tabs)/chat') } catch {}
  }, [sharedIn, router])

  // GH #109: the link/auto-dismiss lifecycle. linkMsg used to be write-only —
  // a pairing failure (or the BUG-029 stale-tap notice) rendered FOREVER,
  // not even tap-dismissable. Auto-dismiss after ~7s; every path (tap, new
  // link, successful connect) funnels through the pure linkToast table.
  useEffect(() => {
    if (!linkMsg) return
    const timer = setTimeout(() => setLinkMsg((m) => linkToast(m, { type: 'timeout' })), 7_000)
    return () => clearTimeout(timer)
  }, [linkMsg])
  const dismissLinkMsg = useCallback(
    () => setLinkMsg((m) => linkToast(m, { type: 'dismiss' })),
    [],
  )

  // The boot banner keeps the old full-screen veil's diagnostics escape
  // hatch: long-press copies the same report Settings → About does.
  const copyBootDiagnostics = useCallback(() => {
    const attemptNow = reconnectAttempt.get()
    const errNow = gatewayError.get()
    const body = [
      `State: ${connectionState.get()}${attemptNow ? ` (attempt ${attemptNow})` : ''}`,
      errNow ? `Error: ${errNow}` : '',
      logText().slice(-4000),
    ].filter(Boolean).join('\n\n')
    void Clipboard.setStringAsync(body || 'No diagnostic logs captured.').then(() => {
      showAlert(tr('settings.about.copyDiagnostics'), tr('settings.about.diagnosticsCopied'), [
        { text: tr('chrome.alert.ok') },
      ])
    })
  }, [])

  // Hold every screen until the fonts are registered — the native splash is
  // still covering the app here, so this is an invisible frame, not a flash.
  if (!fontsReady) {
    return (
      <KeyboardProvider>
        <View style={{ flex: 1, backgroundColor: C.bg }} />
      </KeyboardProvider>
    )
  }

  // NOTE: there is deliberately no `if (!cfg)` branch any more. The layout
  // used to render a second, differently-shaped tree until the gateway
  // dial finished; switching trees unmounted and remounted the whole
  // navigator the moment the agent connected (a visible second "reload").
  // The app is fully usable before the agent is up, so one stable tree
  // renders from the first frame.

  // Cold-boot race: the embedded gateway flips `ready` a beat before its port
  // actually accepts connections, so the FIRST dial can be refused. That is
  // normal — the client immediately arms retry #1 (reconnectAttempt → 1).
  // Flipping the veil to red for that one refusal is the flicker users see.
  // Only surface the hard failure once that first auto-retry has ALSO failed
  // (attempt > 1 = the 3rd total dial) — or when nothing is retrying at all
  // (a terminal pre-connect throw such as an embedded boot error, which never
  // reaches failOnce and therefore never arms a timer). Until then the
  // banner stays in its connecting treatment and the queued retry lands
  // without a flash. `closed` is included: a socket can open and drop
  // during the gateway.ready wait before everConnected flips.
  const failed = !ocMode && !online && !bootPending && (state === 'error' || state === 'closed') && (attempt > 1 || !retryArmed)
  const connecting = !ocMode && (bootPending || (!online && (state === 'connecting' || ((state === 'error' || state === 'closed') && attempt <= 1 && retryArmed))))
  // BUG-005: the boot banner only shows BEFORE the first successful connect
  // of this run (boot / boot-failure). Once the app has been connected, a
  // mid-session drop degrades to the chat screen's own banner — cached
  // history, drafts and the queue strip stay usable either way.
  // (useStore(everConnected) lives in the unconditional hook block — no hook
  // may ever sit below the `!fontsReady` early return.)
  const bootStruggling = !ocMode && !everOpen

  return (
    <>
    <AgentBrowserHost />
    <KeyboardProvider>
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <StatusBar style={barStyle} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: C.bg },
          headerTintColor: C.text,
          contentStyle: { backgroundColor: C.bg },
          headerTitleStyle: { color: C.text, fontWeight: '700' },
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="bot" options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen name="onboarding/thinker" options={{ headerShown: false }} />
        <Stack.Screen name="onboarding/environment" options={{ headerShown: false }} />
        <Stack.Screen name="onboarding/providers" options={{ headerShown: false }} />
        <Stack.Screen name="onboarding/about" options={{ headerShown: false }} />
        <Stack.Screen name="mobile-control" options={{ headerShown: false }} />
      </Stack>
      {/* Boot notice — deliberately NOT a full-screen veil. The app is fully
          usable while the agent boots (terminal, browser, drafts, and the
          composer's offline queue), so boot only earns a slim banner. It is
          boot-only: once this run has connected, a mid-session drop degrades
          to the chat screen's own banner (BUG-005) and never to an overlay.
          Hidden during onboarding: the agent cannot connect before the guest
          exists, and each onboarding step surfaces its own progress/errors —
          the banner only read as a stuck install over step 1. */}
      {!ocMode && !pathname.startsWith('/onboarding') && !online && bootStruggling && (bootPending || state !== 'idle') ? (
        <Pressable
          // Below the app's top bar (insets.top + 4, ~46 tall) and the flat-mode
          // screens' floating pill groups (insets.top + 6 … +46): at +6 the pill
          // sat exactly ON the header, hiding the title and buttons. +56 clears
          // both without moving it otherwise.
          style={[s.bootBanner, { top: insets.top + 56, flexDirection: dir.row }]}
          accessibilityLiveRegion="polite"
          onLongPress={copyBootDiagnostics}
          pointerEvents={failed ? 'auto' : 'none'}
        >
          {failed ? (
            <>
              <View style={s.bootDotErr} />
              <Text style={[s.bootText, s.bootTextErr]} numberOfLines={1}>
                {t('setup.boot.connectionFailed')}
              </Text>
              <Pressable
                style={({ pressed }) => [s.bootRetry, pressed && s.pressed]}
                onPress={() => { void retryNow().catch(() => {}) }}
                accessibilityRole="button"
                accessibilityLabel={t('common.retry')}
                hitSlop={6}
              >
                <Text style={s.bootRetryText}>{t('common.retry')}</Text>
              </Pressable>
            </>
          ) : connecting ? (
            <>
              <Spinner size="small" color={C.accent} />
              <Text style={s.bootText} numberOfLines={1}>
                {t('setup.boot.startingAgent')}
              </Text>
            </>
          ) : null}
        </Pressable>
      ) : null}
      {linkMsg ? <LinkToast msg={linkMsg} onDismiss={dismissLinkMsg} /> : null}

      {/* Attention toasts — above every screen, under nothing but the
          (transient) splash. Tapping one deep-links to its chat. */}
      <SessionToasts />
      {/* Themed dialogs (showAlert) — one host for the whole app. */}
      <AlertDialogHost />
      {/* Browser tool handoff (login / CAPTCHA / destructive confirmation):
          one global prompt above every screen, mounted once per root branch. */}
      <BrowserHandoffPrompt />
      {/* Mobile Control safety gate: takeover / approve prompt from the
          accessibility relay, plus the floating pill's push-to-talk listener. */}
      <MobileHandoffPrompt />
      <MobilePttController />
    </View>
    {splash}
    </KeyboardProvider>
    </>
  )
}

/**
 * Root error boundary — expo-router wraps the ROOT LAYOUT itself in its
 * `Try` boundary ONLY when this module exports `ErrorBoundary` (layouts
 * are otherwise excluded). Without this export, ANY render error thrown
 * by RootLayout — like the launch-crashing "Rendered more hooks than the
 * previous render" fixed above — is uncaught: the app dies natively and
 * MIUI shows the crash-report dialog. With it, the same error degrades
 * to this screen and Retry remounts the layout fresh.
 */
export function ErrorBoundary({ error, retry }: { error: Error; retry: () => void }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const appearance = useStore(themeAppearance)
  const barStyle = appearance === 'light' ? 'dark' : 'light'
  return (
    <View style={{ flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', padding: 30 }}>
      <StatusBar style={barStyle} />
      <Text style={{ color: C.red, fontSize: 19, fontWeight: '800', marginBottom: 12 }}>{t('setup.error.title')}</Text>
      <Text style={{ color: C.textDim, fontSize: 13, textAlign: 'center', marginBottom: 24, lineHeight: 19 }}>
        {error?.message ?? t('setup.error.body')}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 12 }}>
        <Pressable
          style={({ pressed }) => [{ backgroundColor: C.accent, borderRadius: 12, paddingVertical: 14, paddingHorizontal: 28 }, pressed && { opacity: 0.6 }]}
          onPress={retry}
          accessibilityRole="button"
          accessibilityLabel={t('common.retry')}
        >
          <Text style={{ color: C.onAccent, fontSize: 15, fontWeight: '800' }}>{t('common.retry')}</Text>
        </Pressable>
        <Pressable
          style={({ pressed }) => [{ borderRadius: 12, paddingVertical: 14, paddingHorizontal: 20, borderWidth: 1, borderColor: C.border }, pressed && { opacity: 0.6 }]}
          onPress={() => {
            const body = [error?.stack || error?.message || '', logText().slice(-4000)].filter(Boolean).join('\n\n')
            void Clipboard.setStringAsync(body).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 3000)
            })
          }}
          accessibilityRole="button"
          accessibilityLabel={t('settings.about.copyDiagnostics')}
        >
          <Text style={{ color: C.textDim, fontSize: 15, fontWeight: '600' }}>
            {copied ? t('common.copied') : t('settings.about.copyDiagnostics')}
          </Text>
        </Pressable>
      </View>
    </View>
  )
}

const makeS = () => StyleSheet.create({
  pressed: { opacity: 0.6 },
  // Boot banner (was the full-screen veil): a compact centered pill under
  // the status bar. Non-interactive while connecting, so header taps pass
  // through it; only the failure state (Retry) takes touches.
  bootBanner: {
    position: 'absolute',
    alignSelf: 'center',
    zIndex: 50,
    elevation: 50,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    maxWidth: '86%',
    paddingVertical: 7,
    paddingHorizontal: 13,
    backgroundColor: C.bgElev,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.border,
  },
  bootText: { color: C.textDim, fontSize: 12.5, fontWeight: '600', flexShrink: 1 },
  bootTextErr: { color: C.red },
  bootDotErr: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.red },
  bootRetry: { paddingVertical: 2, paddingHorizontal: 4 },
  bootRetryText: { color: C.accentText, fontSize: 12.5, fontWeight: '800' },
  toast: { position: 'absolute', bottom: 40, left: 20, right: 20, backgroundColor: C.bgElev, borderRadius: 12, padding: 14, borderWidth: 1, borderColor: C.border },
  toastText: { color: C.text, fontSize: 13.5, textAlign: 'center' },
})
