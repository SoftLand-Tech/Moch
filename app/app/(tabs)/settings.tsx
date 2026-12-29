import React, { useMemo } from 'react'
import { View, Pressable, StyleSheet, Modal, ScrollView, Linking } from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { SafeAreaView } from 'react-native-safe-area-context'
import { computed } from 'nanostores'
import { useStore } from '@nanostores/react'
import Constants from 'expo-constants'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import { router } from 'expo-router'
import { Icon } from '../../src/components/Icon'
import { MochiMark } from '../../src/components/MochiMark'
import { MochiTheaterModal } from '../../src/components/MochiTheaterModal'
import { MOCHI_STATE_NAMES } from '../../src/components/mochi/mochiStates.gen'
import { ScreenShell } from '../../src/components/ScreenShell'
import { showAlert } from '../../src/components/AlertDialog'
import {
  Card,
  DataChip,
  Field,
  GhostBtn,
  HeaderButton,
  IconTile,
  ListGroup,
  PrimaryBtn,
  Row,
  ScreenScroll,
  SectionLabel,
  SheetBackdrop,
  SheetCard,
  SheetGrabber,
  SheetHeader,
  Spinner,
  Tag,
  Toggle,
  Txt,
  ValueChip,
} from '../../src/components/ui'
import { C, useStyles, setTheme, THEME_OPTIONS, themeId, type ThemeId } from '../../src/lib/theme'
import { runtimeLogTail } from '../../src/lib/mochiRuntime'
import { LOCALE_OPTIONS, localeAtom, setLocale, useDir, useT, tr } from '../../src/lib/strings'
import {
  connConfig,
  connectionState,
  connectThisPhone,
  gatewayError,
  retryNow,
  redactedUrl,
} from '../../src/lib/gateway'
import { activeSession, messages } from '../../src/lib/chat'
import { diagLog, logText } from '../../src/lib/log'
import {
  notificationsEnabled,
  notificationPermission,
  setNotificationsEnabled,
  ensureNotificationPermission,
} from '../../src/lib/push'
import {
  getEmbeddedGateway,
  mochiRuntimeStatus,
  restartEmbeddedRuntime,
  stopEmbeddedRuntime,
  requestBatteryExemption,
  linuxStatus,
  linuxReset,
  linuxBootstrap,
  bootstrapDefaultDistro,
  type LinuxGuestStatus,
} from '../../src/lib/mochiRuntime'
import { distroIdFromName } from '../../src/lib/linuxDistro'
import {
  thinkerAtom,
  ensureOpencodeInstalled,
  provisionMochRuntime,
  startOpencodeServer,
  setThinker,
  stopOpencodeServer,
} from '../../src/lib/thinker'
import { parseAbout, readAbout, saveAbout, type AboutFields } from '../../src/lib/aboutMe'
import { checkForMochUpdate, otaSupported, reloadIntoUpdate } from '../../src/lib/updates'

/** Where the footer links go — the app's own site and the project's issues. */
const SETUP_GUIDE_URL = 'https://moch.softland.tech/setup.html'
const ISSUES_URL = 'https://github.com/SoftLand-Tech/Moch/issues'

export default function Settings() {
  const s = useStyles(makeS)
  return (
    <SafeAreaView style={s.frame} edges={['bottom']}>
      <SettingsInner />
    </SafeAreaView>
  )
}

// ── Data hooks (unchanged polling/behaviour, lifted out of JSX sections) ────

/**
 * Linux guest status + the two long fallible operations. Poll cadence stays
 * 60s: linuxStatus() serves a Python-side cache (a real size walk stat()s
 * every rootfs file — seconds of GIL inside the shared app process).
 */
function useLinuxGuest() {
  const [st, setSt] = React.useState<LinuxGuestStatus | null>(null)
  const [busy, setBusy] = React.useState(false)
  const aliveRef = React.useRef(true)
  const refresh = React.useCallback(async () => {
    try {
      const x = await linuxStatus()
      if (aliveRef.current) setSt(x)
    } catch {}
  }, [])
  React.useEffect(() => {
    aliveRef.current = true
    void refresh()
    const timer = setInterval(() => { void refresh() }, 60_000)
    return () => { aliveRef.current = false; clearInterval(timer) }
  }, [refresh])
  // #112 / BUG-016: bootstrap/reset are long, fallible operations. Await each
  // one, hold the busy state through completion, and surface any failure.
  const runInstall = async () => {
    if (busy) return
    setBusy(true)
    try {
      // "Reinstall" must keep the guest the user already has: map the status
      // distro (a PRETTY_NAME, not an id) back to its DistroId and pin the
      // bootstrap to it. DEFAULT_DISTRO is only for a fresh install — passing
      // it for an existing guest would let a DEFAULT_DISTRO change silently
      // wipe that guest — and the fresh install goes through
      // bootstrapDefaultDistro so an OTA JS on a pre-Alpine native (which
      // rejects 'alpine' with "unsupported distro") falls back to ubuntu.
      //
      // `st` is null until the first poll lands, and "Install" is tappable in
      // that window — so re-read the real status. The poll is also up to 60 s
      // stale, so a Reset in that window leaves st saying "installed" for a
      // directory that is already gone. Never fall back to the cached value:
      // if this read fails, the outer catch reports it instead of guessing at
      // a distro and re-provisioning (deleting) a guest.
      // bootstrapDefaultDistro also pins to an installed guest, so this is
      // belt-and-braces.
      const fresh = await linuxStatus()
      if (fresh) setSt(fresh)
      const known = fresh
      const r = await (known?.bootstrapped
        ? linuxBootstrap(distroIdFromName(known.distro))
        : bootstrapDefaultDistro())
      if (!r || r.ok === false) {
        showAlert(
          tr('linux.install.failed', { why: r?.error || r?.steps || tr('settings.linux.noResult') }),
          undefined,
          [{ text: tr('chrome.alert.ok') }],
        )
        return
      }
      await refresh()
      // An old native rejects Alpine and installs Ubuntu instead; say so.
      if ((r as { fallback?: boolean }).fallback) {
        showAlert(tr('setup.env.fallback.ubuntu'), undefined, [{ text: tr('chrome.alert.ok') }])
      }
      // Bootstrap no longer auto-starts the agent (it raced onboarding's
      // package installs): kick the venv setup + gateway start now that the
      // guest is ready, in the background — the boot banner tracks progress.
      void provisionMochRuntime().catch(() => {})
    } catch (e) {
      showAlert(
        tr('linux.install.failed', { why: e instanceof Error ? e.message : String(e) }),
        undefined,
        [{ text: tr('chrome.alert.ok') }],
      )
    } finally {
      setBusy(false)
    }
  }
  const runReset = async () => {
    if (busy) return
    setBusy(true)
    try {
      const r = await linuxReset()
      if (!r) {
        showAlert(
          tr('linux.reset.failed', { why: tr('settings.linux.refused') }),
          undefined,
          [{ text: tr('chrome.alert.ok') }],
        )
        return
      }
      // The poll is 60 s: without this the row keeps claiming the guest is
      // installed and the next Install would target the distro it just lost.
      await refresh()
    } catch (e) {
      showAlert(
        tr('linux.reset.failed', { why: e instanceof Error ? e.message : String(e) }),
        undefined,
        [{ text: tr('chrome.alert.ok') }],
      )
    } finally {
      setBusy(false)
    }
  }
  return { st, busy, installed: !!st?.bootstrapped, runInstall, runReset, refresh }
}

/** Embedded gateway / Mochi runtime status + battery-exemption request. */
function useRuntimeInfo() {
  const [gw, setGw] = React.useState<{ ready: boolean; port: number | null; hermesVersion?: string | null; warning?: string | null; error?: string | null } | null>(null)
  const [battery, setBattery] = React.useState<'idle' | 'already' | 'requested'>('idle')
  React.useEffect(() => {
    let alive = true
    const tick = () => {
      getEmbeddedGateway().then((g) => { if (alive) setGw(g) }).catch(() => {})
      mochiRuntimeStatus().then((st) => {
        if (alive) setGw((prev) => prev ? { ...prev, hermesVersion: st.hermesVersion } : { ready: false, port: null, hermesVersion: st.hermesVersion })
      }).catch(() => {})
    }
    tick()
    const timer = setInterval(tick, 5000)
    return () => { alive = false; clearInterval(timer) }
  }, [])
  const requestExemption = () => {
    void requestBatteryExemption().then((r) => { if (r) setBattery(r) }).catch(() => {})
  }
  return { gw, battery, requestExemption }
}

/** Installed app version (#66 / BUG-119): native first, expo config fallback. */
function appVersion(): string {
  // nativeAppVersion still ships on the native module's constants but is
  // untyped in expo-constants v57's surface — read it through a narrow cast.
  const c = Constants as typeof Constants & { nativeAppVersion?: string | null }
  return c.nativeAppVersion ?? Constants.expoConfig?.version ?? '—'
}

/** Native build/versionCode (Android versionCode, iOS build number). */
function appBuild(): string {
  const c = Constants as typeof Constants & { nativeBuildVersion?: string | null }
  return c.nativeBuildVersion ?? '—'
}

// ── Screen ──────────────────────────────────────────────────────────────────

function SettingsInner() {
  const s = useStyles(makeS)
  // useT/useDir subscribe: the whole screen re-renders and mirrors on a
  // language switch, with no restart (never I18nManager.forceRTL).
  const t = useT()
  const dir = useDir()
  const cfg = useStore(connConfig)
  const locale = useStore(localeAtom)
  const state = useStore(connectionState)
  const err = useStore(gatewayError)
  const logs = useStore(diagLog)
  const sid = useStore(activeSession)
  // Primitive count only — the messages array gets a fresh identity on every
  // stream flush (33ms cadence), which would re-render this whole tree; a
  // length computed re-renders only when a message is added or removed. The
  // two clipboard exports read the live array imperatively at press time.
  const msgCount = useStore(useMemo(() => computed(messages, (m) => m.length), []))
  const notifOn = useStore(notificationsEnabled)
  const thinker = useStore(thinkerAtom)
  // OpenCode mode hides the Hermes-only rows (Skills, Fleet, Crew) exactly as
  // the shell hides their screens — SPEC-NEXT rule 8. Connectors is shared:
  // it manages the MCP hub and opens a private gateway channel if needed.
  const ocMode = thinker === 'opencode'
  const activeTheme = useStore(themeId)
  const [aboutBusy, setAboutBusy] = React.useState(false)
  const [langOpen, setLangOpen] = React.useState(false)
  const [theaterOpen, setTheaterOpen] = React.useState(false)
  const [thinkerOpen, setThinkerOpen] = React.useState(false)
  const [thinkerBusy, setThinkerBusy] = React.useState(false)
  const [reconnecting, setReconnecting] = React.useState(false)
  const [thinkerStageMsg, setThinkerStageMsg] = React.useState<string | null>(null)
  const [thinkerErr, setThinkerErr] = React.useState<string | null>(null)
  const [aboutOpen, setAboutOpen] = React.useState(false)
  const [aboutForm, setAboutForm] = React.useState<AboutFields>({ name: '', work: '', extra: '' })
  const [aboutError, setAboutError] = React.useState<string | null>(null)
  // OTA (expo-updates): manual check from the About section. The native side
  // already checks on every launch (CHECK_ON_LAUNCH=ALWAYS) and applies on
  // the next cold start; this row is the immediate/visible path.
  const [updateState, setUpdateState] = React.useState<'idle' | 'checking' | 'ready' | 'uptodate'>('idle')
  const notifPerm = useStore(notificationPermission)
  const linux = useLinuxGuest()
  const runtime = useRuntimeInfo()

  // ── Connection hero ──────────────────────────────────────────────────────
  // In OpenCode mode the agent is the on-device OpenCode server (127.0.0.1:4096);
  // Hermes gateway is intentionally not booted. Show the same connected state
  // instead of a misleading "No computer / Disconnected" card.
  const connected = ocMode || state === 'open'
  const connecting = !ocMode && state === 'connecting'
  const stateLabel =
    ocMode ? t('settings.conn.connected')
    : connected ? t('settings.conn.connected')
    : connecting ? t('settings.conn.connecting')
    : state === 'error' ? t('settings.conn.error')
    : t('settings.conn.offline')
  const stateKind = connected ? 'green' as const : connecting ? 'amber' as const : 'red' as const
  const heroHost = ocMode
    ? '127.0.0.1:4096'
    : cfg ? cfg.host : t('settings.conn.none')
  const heroSub = ocMode
    ? t('settings.thinker.server.sub')
    : cfg
      ? cfg.tls ? t('settings.conn.secure') : t('settings.conn.plain')
      : t('settings.conn.noneSub')

  // ── Runtime / Linux rows ────────────────────────────────────────────────
  const runtimeValue = ocMode
    ? t('settings.runtime.running')
    : runtime.gw?.ready
      ? t('settings.runtime.running')
      : runtime.gw?.error
        ? t('settings.runtime.unavailable')
        : runtime.gw ? t('settings.runtime.starting') : t('settings.runtime.unavailable')
  const runtimeKind = ocMode
    ? 'green' as const
    : runtime.gw?.ready ? 'green' as const : runtime.gw?.error ? 'red' as const : runtime.gw ? 'amber' as const : 'gray' as const
  const linuxValue = linux.installed
    ? `${linux.st?.distro ?? 'guest'} · ${linux.st?.sizeMb ?? 0} MB`
    : linux.st?.sizeMb ? t('settings.linux.settingUp') : t('settings.linux.notInstalled')

  // ── Thinker / models rows ───────────────────────────────────────────────
  const thinkerValue =
    thinker === 'moch' ? t('settings.thinker.moch')
    : t('settings.thinker.server')


  // ── Language picker ─────────────────────────────────────────────────────
  const currentNative = LOCALE_OPTIONS.find((l) => l.id === locale)?.native ?? locale

  // ── Actions (all pre-existing behaviour, copy localized) ────────────────
  const copyDiagnostics = async () => {
    const text = [
      // #66 / BUG-119: the real installed build (was a hardcoded "Moch v1.0").
      `Moch v${appVersion()} (${appBuild()})`,
      `Server: ${cfg ? redactedUrl(cfg) : '—'}`,
      `State: ${state}${err ? ` (${err.slice(0, 200)})` : ''}`,
      `Session: ${sid ?? '—'} · messages: ${msgCount}`,
      ``,
      `--- log ---`,
      logText().slice(-4000),
    ].join('\n')
    await Clipboard.setStringAsync(text)
    showAlert(t('settings.about.copied.title'), t('settings.about.diagnosticsCopied'), [
      { text: t('chrome.alert.ok') },
    ])
  }

  const exportTranscript = async () => {
    const text = messages.get().map((m) => `[${new Date(m.ts).toLocaleString(locale)}] ${m.role}: ${m.text}`).join('\n\n')
    if (!text) {
      showAlert(t('settings.about.empty.title'), t('settings.about.noMessages'), [
        { text: t('chrome.alert.ok') },
      ])
      return
    }
    // BUG-077: say so when the clipboard cap clips the export.
    const clipped = text.length > 50000
    await Clipboard.setStringAsync(text.slice(0, 50000))
    showAlert(
      t('settings.about.copied.title'),
      clipped ? t('settings.about.transcriptClipped') : t('settings.about.transcriptCopied'),
      [{ text: t('chrome.alert.ok') }],
    )
  }

  const reconnect = () => {
    if (reconnecting || thinkerBusy) return
    if (thinker === 'moch') {
      // Moch reconnect always ensures/provisions the runtime first. The boot
      // supervisor intentionally does NOT run hidden installs, and the runtime
      // state poll can lag a tap by up to 5s — never make recovery depend on
      // `runtime.gw?.error` being observed.
      setReconnecting(true)
      void (async () => {
        try {
          const ensured = await provisionMochRuntime().catch((e) => ({
            ok: false,
            code: 1,
            stdout: '',
            stderr: e instanceof Error ? e.message : String(e),
          }))
          if (!ensured.ok) {
            showAlert(
              t('settings.phone.retryFailed'),
              ensured.stderr || t('settings.thinker.mochFailed'),
              [{ text: t('chrome.alert.ok') }],
            )
            return
          }
          await connectThisPhone({ timeoutMs: 180_000 })
        } catch (e) {
          showAlert(t('settings.phone.retryFailed'), String(e), [{ text: t('chrome.alert.ok') }])
        } finally {
          setReconnecting(false)
        }
      })()
      return
    }
    void retryNow().catch((e) => showAlert(t('settings.phone.retryFailed'), String(e), [{ text: t('chrome.alert.ok') }]))
  }

  const confirmLinuxReset = () => {
    showAlert(t('settings.linux.reset.title'), t('settings.linux.reset.body'), [
      { text: t('common.cancel'), style: 'cancel' },
      { text: t('settings.linux.reset.confirm'), style: 'destructive', onPress: () => { void linux.runReset() } },
    ])
  }

  const confirmLinuxReinstall = () => {
    // A stale stamp (a bundle bump) or a different distro makes bootstrap
    // rebuild the tree: every package and the venv inside is lost. Say that
    // instead of promising the contents are kept. reinstall_replaces comes
    // from the same rootfs_action bootstrap() runs, so it is accurate for an
    // incomplete tree too (proot missing + live rootfs = repaired in place).
    const replaces = !!linux.st?.reinstallReplaces
    const body = replaces
      ? t('settings.linux.reinstall.replaceBody')
      : t('settings.linux.reinstall.body')
    showAlert(t('settings.linux.reinstall.title'), body, [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('settings.linux.reinstall.confirm'),
        style: replaces ? 'destructive' : 'default',
        onPress: () => { void linux.runInstall() },
      },
    ])
  }

  const openThinkerSheet = () => {
    if (linux.busy) return
    if (!thinkerBusy) {
      setThinkerErr(null)
      setThinkerStageMsg(null)
    }
    setThinkerOpen(true)
  }

  const closeThinkerSheet = () => {
    if (!thinkerBusy) setThinkerOpen(false)
  }

  /**
   * Thinker switch: picker sheet instead of the old two-button alert. Picking
   * OpenCode ensures the Linux guest and OpenCode binary are installed and
   * starts the server before switching.
   */
  const chooseThinker = (id: 'moch' | 'opencode') => {
    if (id === thinker || thinkerBusy || linux.busy) return
    if (id === 'opencode') {
      setThinkerBusy(true)
      setThinkerErr(null)
      setThinkerStageMsg(t('settings.thinker.checking'))
      void (async () => {
        try {
          const inst = await ensureOpencodeInstalled({
            autoInstallGuest: true,
            onStage: (stage, pct) => {
              if (stage === 'guest') {
                setThinkerStageMsg(t('settings.thinker.installingGuest'))
              } else if (stage === 'downloading') {
                setThinkerStageMsg(
                  pct !== undefined
                    ? t('settings.thinker.downloadingPct', { pct })
                    : t('settings.thinker.downloading'),
                )
              }
            },
          })
          void linux.refresh()
          if (!inst.ok) {
            setThinkerErr(inst.stderr || t('settings.thinker.installFailed'))
            return
          }
          setThinkerStageMsg(t('settings.thinker.starting'))
          const up = await startOpencodeServer()
          if (!up.ok) {
            setThinkerErr(t('settings.thinker.serverFailed'))
            return
          }
          await setThinker('opencode')
          setThinkerOpen(false)
          showAlert(t('settings.thinker.selected.title'), t('settings.thinker.selected.body'), [
            { text: t('chrome.alert.ok') },
          ])
        } catch (e) {
          setThinkerErr(e instanceof Error ? e.message : String(e))
        } finally {
          setThinkerBusy(false)
          setThinkerStageMsg(null)
        }
      })()
      return
    }
    setThinkerBusy(true)
    setThinkerErr(null)
    setThinkerStageMsg(t('settings.thinker.stopping'))
    void (async () => {
      try {
        // Provision/verify the Moch Python runtime BEFORE stopping OpenCode:
        // if the package mirror is unreachable, the current OpenCode thinker
        // must remain usable (stopping its server first left OpenCode selected
        // with 127.0.0.1:4096 dead after a failed switch).
        setThinkerStageMsg(t('settings.thinker.preparingMoch'))
        const ensured = await provisionMochRuntime()
        if (!ensured.ok) {
          setThinkerErr(ensured.stderr || t('settings.thinker.mochFailed'))
          return
        }
        setThinkerStageMsg(t('settings.thinker.stopping'))
        await stopOpencodeServer().catch(() => {})
        setThinkerStageMsg(t('settings.thinker.startingMoch'))
        await setThinker('moch')
        // Start/dial the Hermes gateway when it answers.
        void connectThisPhone({ timeoutMs: 90_000 }).catch(() => {})
        setThinkerOpen(false)
      } catch (e) {
        setThinkerErr(e instanceof Error ? e.message : String(e))
      } finally {
        setThinkerBusy(false)
        setThinkerStageMsg(null)
      }
    })()
  }

  /** Open the editable About-me sheet, prefilled from the stored profile. */
  const openAbout = () => {
    void (async () => {
      if (aboutBusy) return
      setAboutBusy(true)
      setAboutError(null)
      try {
        const entries = await readAbout()
        setAboutForm(parseAbout(entries))
        setAboutOpen(true)
      } finally {
        setAboutBusy(false)
      }
    })()
  }

  const saveAboutSheet = () => {
    void (async () => {
      if (aboutBusy) return
      setAboutBusy(true)
      setAboutError(null)
      try {
        const r = await saveAbout(aboutForm)
        if (!r.ok) {
          setAboutError(r.error ?? t('settings.about.saveFailedWhy', { why: 'RPC' }))
          return
        }
        setAboutOpen(false)
      } catch (e) {
        setAboutError(e instanceof Error ? e.message : String(e))
      } finally {
        setAboutBusy(false)
      }
    })()
  }

  // Manual OTA check: honest three-way result, restart offer when ready.
  const runUpdateCheck = () => {
    if (updateState === 'checking') return
    setUpdateState('checking')
    void (async () => {
      const r = await checkForMochUpdate()
      if (r.error) {
        showAlert(
          t('settings.updates.check'),
          t('settings.updates.failed', { why: r.error }),
          [{ text: t('chrome.alert.ok') }],
        )
        setUpdateState('idle')
      } else if (r.available) {
        setUpdateState('ready')
        showAlert(t('settings.updates.ready.title'), t('settings.updates.ready.body'), [
          { text: t('common.close'), style: 'cancel' },
          {
            text: t('settings.updates.restart'),
            onPress: () => { void reloadIntoUpdate() },
          },
        ])
      } else {
        setUpdateState('uptodate')
        setTimeout(() => setUpdateState('idle'), 4000)
      }
    })()
  }

  const pickLocale = (id: (typeof LOCALE_OPTIONS)[number]['id']) => {
    void Haptics.selectionAsync()
    void setLocale(id)
    setLangOpen(false)
  }

  const themeCaption = (id: ThemeId): string => {
    switch (id) {
      case 'mocheme':
        return t('settings.theme.mocheme.caption')
      case 'relay':
        return t('settings.theme.relay.caption')
      case 'matcha':
        return t('settings.theme.matcha.caption')
      case 'sakura':
        return t('settings.theme.sakura.caption')
      case 'espresso':
        return t('settings.theme.espresso.caption')
      case 'cream':
        return t('settings.theme.cream.caption')
      default:
        return ''
    }
  }

  const openExternal = (url: string) => {
    void Linking.openURL(url).catch(() => {})
  }

  const updateLabel = t('settings.updates.check')

  return (
    <ScreenShell title={t('settings.title')} showBrand>
      <ScreenScroll contentContainerStyle={s.content}>
        {/* Connection card (mockup hero): tinted Card, mono host:port, real
            gateway state/error, no fake "secure" while disconnected. */}
        <Card style={[s.hero, connected ? s.heroConnected : connecting ? s.heroConnecting : s.heroDown]}>
          <View style={[s.heroTop, { flexDirection: dir.row }]}>
            <Txt size={13} weight="700" mono ltr numberOfLines={1} style={s.heroHost}>
              {heroHost}
            </Txt>
            <Tag kind={stateKind}>{stateLabel}</Tag>
          </View>
          <Txt size={11} color={C.textDim} style={s.heroSub} numberOfLines={2}>
            {heroSub}
          </Txt>
          {!ocMode && err ? (
            <Txt size={10.5} color={C.red} numberOfLines={2} style={s.heroErr}>
              {err}
            </Txt>
          ) : null}
          {!ocMode ? (
            <View style={[s.heroActions, { flexDirection: dir.row }]}>
              <GhostBtn
                label={reconnecting ? t('settings.linux.settingUp') : t('settings.phone.reconnect')}
                onPress={reconnect}
                small
                style={s.heroBtn}
              />
            </View>
          ) : null}
        </Card>

        {/* ── Appearance ────────────────────────────────────────────────── */}
        <SectionLabel icon="palette">{t('settings.section.appearance')}</SectionLabel>
        <View style={[s.themeGrid, { flexDirection: dir.row }]}>
          {THEME_OPTIONS.map((opt) => {
            const active = activeTheme === opt.id
            return (
              <Card
                key={opt.id}
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
                  void setTheme(opt.id)
                }}
                accessibilityLabel={t(
                  active ? 'settings.theme.cardActiveA11y' : 'settings.theme.cardA11y',
                  { name: opt.name },
                )}
                style={[s.themeCard, active && s.themeCardOn]}
              >
                <View style={[s.themeHead, { flexDirection: dir.row }]}>
                  <View style={[s.themeSwatches, { flexDirection: dir.row }]}>
                    {opt.swatches.map((hex, i) => (
                      <View
                        key={`${opt.id}-${i}`}
                        style={[s.themeSwatch, { backgroundColor: hex }]}
                      />
                    ))}
                  </View>
                  {active ? <Icon name="check" size={13} color={C.accentText} /> : null}
                </View>
                <Txt size={12.5} weight="700" numberOfLines={1} style={[s.themeName, { textAlign: dir.textAlign }]}>
                  {opt.name}
                </Txt>
                <Txt size={10.5} color={C.textDim} numberOfLines={1} style={{ textAlign: dir.textAlign }}>
                  {themeCaption(opt.id)}
                </Txt>
              </Card>
            )
          })}
        </View>
        <ListGroup>
          <Row
            style={s.rowTall}
            lead={<IconTile name="palette" size="md" />}
            title={t('settings.appearance.browse')}
            chevron
            onPress={() => router.navigate('/(tabs)/themes')}
            accessibilityLabel={t('settings.appearance.browseA11y')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="languages" size="md" />}
            title={t('settings.language.label')}
            end={<ValueChip icon="globe">{currentNative}</ValueChip>}
            chevron
            onPress={() => setLangOpen(true)}
            accessibilityLabel={t('settings.language.rowA11y', { name: currentNative })}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="sparkles" size="md" />}
            title={t('settings.theater.row')}
            end={<DataChip>{t('settings.theater.count', { n: MOCHI_STATE_NAMES.length })}</DataChip>}
            chevron
            onPress={() => setTheaterOpen(true)}
            accessibilityLabel={t('settings.theater.title')}
          />
        </ListGroup>

        {/* ── Agent ─────────────────────────────────────────────────────── */}
        <SectionLabel icon="cpu">{t('settings.section.agent')}</SectionLabel>
        <ListGroup>
          <Row
            style={s.rowTall}
            lead={<IconTile name="bot" size="md" />}
            title={t('settings.row.thinker')}
            end={<DataChip>{thinkerValue}</DataChip>}
            chevron
            onPress={openThinkerSheet}
            accessibilityLabel={t('settings.thinker.switch')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="sparkles" size="md" />}
            title={t('settings.row.models')}
            chevron
            onPress={() => router.push('/(tabs)/agent')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="key" size="md" />}
            title={t('settings.thinker.providers')}
            chevron
            onPress={() => router.push('/onboarding/providers')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="terminal" size="md" />}
            title={t('settings.agent.skills')}
            chevron
            onPress={() => router.push('/(tabs)/skills')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="plug" size="md" />}
            title={t('settings.row.connectors')}
            chevron
            onPress={() => router.push('/(tabs)/connectors')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="smartphone" size="md" />}
            title={t('mobile.settings.row')}
            subtitle={t('mobile.settings.row.sub')}
            chevron
            onPress={() => router.push('/mobile-control')}
            accessibilityLabel={t('mobile.settings.row')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="hard-drive" size="md" />}
            title={t('settings.row.linux')}
            end={<DataChip>{linuxValue}</DataChip>}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="download" size="md" />}
            title={linux.installed ? t('settings.linux.reinstall') : t('settings.linux.install')}
            end={linux.busy ? <Spinner size="small" color={C.accent} /> : undefined}
            onPress={
              linux.busy || thinkerBusy
                ? undefined
                : () => {
                    // Any tree on disk gets a confirmation — but which one comes
                    // from reinstall_replaces, which native computes with the same
                    // rootfs_action bootstrap() uses. An interrupted reset that
                    // only lost bin/proot is repaired in place (packages kept, no
                    // replacement), so forcing the destructive copy would be a lie.
                    if (linux.installed || linux.st?.guestTree) confirmLinuxReinstall()
                    else void linux.runInstall()
                  }
            }
          />
          {linux.installed ? (
            <Row
              style={s.rowTall}
              lead={<IconTile name="trash-2" size="md" />}
              title={t('settings.linux.reset')}
              onPress={linux.busy || thinkerBusy ? undefined : confirmLinuxReset}
            />
          ) : null}
          <Row
            style={s.rowTall}
            lead={<IconTile name="cpu" size="md" />}
            title={t('settings.runtime.embedded')}
            end={<Tag kind={runtimeKind}>{runtimeValue}</Tag>}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="refresh-cw" size="md" />}
            title={t('settings.runtime.restart')}
            onPress={() => { void restartEmbeddedRuntime().catch(() => {}) }}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="power" size="md" />}
            title={t('settings.runtime.stop')}
            onPress={() => { void stopEmbeddedRuntime().then(() => { /* process exits shortly */ }).catch(() => {}) }}
          />
          {runtime.gw?.warning ? (
            <Row
              style={s.rowTall}
              lead={<IconTile name="triangle-alert" size="md" />}
              title={t('settings.runtime.warning')}
              subtitle={runtime.gw.warning}
              onPress={() => {
                if (runtime.gw?.warning) showAlert(t('settings.runtime.warning'), runtime.gw.warning)
              }}
            />
          ) : null}
          <Row
            style={s.rowTall}
            lead={<IconTile name="file-text" size="md" />}
            title={t('settings.runtime.log')}
            subtitle={t('settings.runtime.log.sub')}
            onPress={() => {
              void (async () => {
                const tail = await runtimeLogTail(30_000)
                const text = tail.trim()
                  ? tail
                  : '(empty — the gateway log does not exist yet)'
                await Clipboard.setStringAsync(text)
                showAlert(t('settings.runtime.log'), text.slice(-3000), [{ text: 'OK' }])
              })()
            }}
          />
        </ListGroup>

        {/* ── Automation ────────────────────────────────────────────────── */}
        <SectionLabel icon="users">{t('settings.section.automation')}</SectionLabel>
        <ListGroup>
          {/* Fleet + Crew are Hermes-only; OpenCode's automation scheduler
              keeps the Automations row alive in oc mode (item: blocked
              features are hidden, not dead-ended). */}
          {!ocMode ? (
            <Row
              style={s.rowTall}
              lead={<IconTile name="bot" size="md" />}
              title={t('fleet.title')}
              external
              onPress={() => router.push('/(tabs)/fleet')}
            />
          ) : null}
          {!ocMode ? (
            <Row
              style={s.rowTall}
              lead={<IconTile name="users" size="md" />}
              title={t('crew.title')}
              external
              onPress={() => router.push('/(tabs)/crew')}
            />
          ) : null}
          <Row
            style={s.rowTall}
            lead={<IconTile name="timer" size="md" />}
            title={t('automations.title')}
            external
            onPress={() => router.push('/(tabs)/automations')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="bell" size="md" />}
            title={t('settings.notifications.title')}
            end={
              <Toggle
                value={notifOn}
                onChange={(v) => { void setNotificationsEnabled(v) }}
                accessibilityLabel={t('settings.notifications.toggleA11y')}
              />
            }
          />
          {/* #7: once permission is granted the row disappears — the atom
              updates right after ensureNotificationPermission() resolves. */}
          {notifPerm !== 'granted' ? (
            <Row
              style={s.rowTall}
              lead={<IconTile name="bell" size="md" />}
              title={t('settings.notifications.enable')}
              chevron
              onPress={() => { void ensureNotificationPermission().catch(() => {}) }}
            />
          ) : null}
        </ListGroup>

        {/* ── Memory & phone ────────────────────────────────────────────── */}
        <SectionLabel icon="user">{t('settings.section.memory')}</SectionLabel>
        <ListGroup>
          <Row
            style={s.rowTall}
            lead={<IconTile name="user" size="md" />}
            title={t('settings.memory.about')}
            external
            onPress={openAbout}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="shield-check" size="md" />}
            title={t('settings.phone.local')}
            end={<Tag kind="green">{t('settings.row.onDevice')}</Tag>}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="circle-check" size="md" />}
            title={t('settings.phone.approvals')}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="battery-medium" size="md" />}
            title={t('settings.row.battery')}
            end={runtime.battery === 'already' ? <Tag kind="green">{t('settings.runtime.battery.exempted')}</Tag> : undefined}
            onPress={runtime.battery === 'already' ? undefined : runtime.requestExemption}
          />
        </ListGroup>


        {/* ── About ─────────────────────────────────────────────────────── */}
        <SectionLabel icon="info">{t('settings.section.about')}</SectionLabel>
        <ListGroup>
          {otaSupported() ? (
            <Row
              style={s.rowTall}
              lead={<IconTile name="download" size="md" />}
              title={updateLabel}
              end={
                updateState === 'checking' ? (
                  <Spinner size="small" color={C.accent} />
                ) : updateState === 'uptodate' ? (
                  <Tag kind="green">{t('settings.updates.uptodate')}</Tag>
                ) : updateState === 'ready' ? (
                  <Tag kind="accent">{t('settings.updates.ready.row')}</Tag>
                ) : undefined
              }
              chevron={updateState === 'idle'}
              onPress={updateState === 'idle' ? runUpdateCheck : undefined}
              accessibilityLabel={t('settings.updates.a11y')}
            />
          ) : null}
          <Row
            style={s.rowTall}
            lead={<IconTile name="copy" size="md" />}
            title={t('settings.about.copyDiagnostics')}
            onPress={() => { void copyDiagnostics() }}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="file-text" size="md" />}
            title={t('settings.about.export')}
            external
            onPress={() => { void exportTranscript() }}
          />
          <Row
            style={s.rowTall}
            lead={<IconTile name="info" size="md" />}
            title={t('settings.row.version')}
            end={<Txt size={11} mono color={C.textFaint}>{`${appVersion()} · ${appBuild()}`}</Txt>}
          />
        </ListGroup>
        <Txt size={10.5} color={C.textFaint} style={s.aboutCounts}>
          {t('settings.about.counts', { logs: logs.length, msgs: msgCount })}
        </Txt>

        {/* ── Footer ────────────────────────────────────────────────────── */}
        <Card style={s.footer}>
          <View style={[s.footerBrand, { flexDirection: dir.row }]}>
            <MochiMark size={28} />
            <Txt size={14.5} weight="700">{t('core.wordmark')}</Txt>
            <Tag kind="gray">{`v${appVersion()}`}</Tag>
          </View>
          <Txt size={11.5} color={C.textFaint} center style={s.footerSub}>
            {t('settings.footer.tagline')}
          </Txt>
          <View style={[s.footerLinks, { flexDirection: dir.row }]}>
            <Pressable onPress={() => openExternal(SETUP_GUIDE_URL)} accessibilityRole="link" hitSlop={6}>
              <Txt size={11.5} color={C.textDim}>{t('settings.footer.setupGuide')}</Txt>
            </Pressable>
            <View style={s.footerBar} />
            <Pressable onPress={() => openExternal(ISSUES_URL)} accessibilityRole="link" hitSlop={6}>
              <Txt size={11.5} color={C.textDim}>{t('settings.footer.reportIssue')}</Txt>
            </Pressable>
          </View>
        </Card>
      </ScreenScroll>

      {/* Language sheet — native names + check, current highlighted. */}
      <Modal
        visible={langOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setLangOpen(false)}
      >
        <View style={s.sheetRoot}>
          <SheetBackdrop onPress={() => setLangOpen(false)} />
          <SheetCard style={s.sheetCard}>
            <SheetGrabber />
            <View style={[s.sheetHead, { flexDirection: dir.row }]}>
              <View style={s.sheetHeadBody}>
                <SheetHeader title={t('settings.section.language')} />
              </View>
              <HeaderButton onPress={() => setLangOpen(false)} accessibilityLabel={t('common.close')}>
                <Icon name="x" size={14} color={C.textDim} />
              </HeaderButton>
            </View>
            <Txt size={10.5} color={C.textDim} style={s.sheetHint}>
              {t('settings.language.sheetHint')}
            </Txt>
            {LOCALE_OPTIONS.map((opt) => {
              const active = opt.id === locale
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => pickLocale(opt.id)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={opt.native}
                  style={({ pressed }) => [
                    s.langRow,
                    { flexDirection: dir.row },
                    active && s.langRowOn,
                    pressed && s.pressed,
                  ]}
                >
                  <Txt size={13.5} weight={active ? '700' : '500'} color={active ? C.accent : C.text}>
                    {opt.native}
                  </Txt>
                  {active ? <Icon name="check" size={16} color={C.accent} /> : null}
                </Pressable>
              )
            })}
          </SheetCard>
        </View>
      </Modal>

      {/* Thinker picker sheet — current thinker selected & locked, the other
          one installs/starts OpenCode or switches back to Moch. */}
      <Modal
        visible={thinkerOpen}
        transparent
        animationType="slide"
        onRequestClose={closeThinkerSheet}
      >
        <View style={s.sheetRoot}>
          <SheetBackdrop onPress={closeThinkerSheet} />
          <SheetCard style={s.sheetCard}>
            <SheetGrabber />
            <View style={[s.sheetHead, { flexDirection: dir.row }]}>
              <View style={s.sheetHeadBody}>
                <SheetHeader title={t('settings.thinker.switch.title')} />
              </View>
              <HeaderButton
                onPress={closeThinkerSheet}
                disabled={thinkerBusy}
                accessibilityLabel={t('common.close')}
              >
                <Icon name="x" size={14} color={C.textDim} />
              </HeaderButton>
            </View>
            {(
              [
                { id: 'moch' as const, label: t('settings.thinker.moch') },
                { id: 'opencode' as const, label: t('settings.thinker.opencode') },
              ]
            ).map((opt) => {
              const active = opt.id === thinker
              const rowDisabled = active || thinkerBusy
              return (
                <Pressable
                  key={opt.id}
                  onPress={rowDisabled ? undefined : () => chooseThinker(opt.id)}
                  disabled={rowDisabled}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active, disabled: rowDisabled }}
                  accessibilityLabel={opt.label}
                  style={({ pressed }) => [
                    s.langRow,
                    { flexDirection: dir.row },
                    active && s.langRowOn,
                    active && s.thinkerRowOn,
                    !active && thinkerBusy && s.rowDisabled,
                    pressed && s.pressed,
                  ]}
                >
                  <Txt
                    size={13.5}
                    weight={active ? '700' : '500'}
                    color={active ? C.accent : C.text}
                  >
                    {opt.label}
                  </Txt>
                  {active ? <Icon name="check" size={16} color={C.accent} /> : null}
                </Pressable>
              )
            })}
            {thinkerBusy ? (
              <View style={[s.thinkerStatusRow, { flexDirection: dir.row }]}>
                <Spinner size="small" color={C.accent} />
                <Txt size={12} color={C.textDim} style={s.thinkerStatusText}>
                  {thinkerStageMsg ?? t('settings.thinker.checking')}
                </Txt>
              </View>
            ) : null}
            {thinkerErr ? (
              <Txt size={12} color={C.red} style={s.thinkerError}>
                {thinkerErr}
              </Txt>
            ) : null}
          </SheetCard>
        </View>
      </Modal>

      {/* About-me editor — AGENTS.md pattern #2: RNKC KeyboardAvoidingView as
          the Modal's full-screen root; fields scroll above the IME. */}
      <Modal
        visible={aboutOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setAboutOpen(false)}
      >
        <KeyboardAvoidingView style={s.sheetRoot} behavior="padding">
          <SheetBackdrop onPress={() => { if (!aboutBusy) setAboutOpen(false) }} />
          <SheetCard style={s.sheetCard}>
            <SheetGrabber />
            <View style={[s.sheetHead, { flexDirection: dir.row }]}>
              <View style={s.sheetHeadBody}>
                <SheetHeader title={t('settings.memory.about.title')} />
              </View>
              <HeaderButton
                onPress={() => { if (!aboutBusy) setAboutOpen(false) }}
                accessibilityLabel={t('common.close')}
              >
                <Icon name="x" size={14} color={C.textDim} />
              </HeaderButton>
            </View>
            <ScrollView keyboardShouldPersistTaps="handled" style={s.aboutForm}>
              <Txt size={10.5} color={C.textDim} style={s.aboutLabel}>
                {t('settings.about.field.name')}
              </Txt>
              <Field
                value={aboutForm.name}
                onChangeText={(v) => setAboutForm((f) => ({ ...f, name: v }))}
                placeholder={t('settings.about.field.name')}
                returnKeyType="next"
                accessibilityLabel={t('settings.about.field.name')}
              />
              <Txt size={10.5} color={C.textDim} style={s.aboutLabel}>
                {t('settings.about.field.work')}
              </Txt>
              <Field
                value={aboutForm.work}
                onChangeText={(v) => setAboutForm((f) => ({ ...f, work: v }))}
                placeholder={t('settings.about.field.work')}
                returnKeyType="next"
                accessibilityLabel={t('settings.about.field.work')}
              />
              <Txt size={10.5} color={C.textDim} style={s.aboutLabel}>
                {t('settings.about.field.extra')}
              </Txt>
              <Field
                multiline
                value={aboutForm.extra}
                onChangeText={(v) => setAboutForm((f) => ({ ...f, extra: v }))}
                placeholder={t('settings.about.field.extra')}
                accessibilityLabel={t('settings.about.field.extra')}
              />
              {aboutError ? (
                <Txt size={10.5} color={C.red} style={s.aboutError}>
                  {t('settings.about.saveFailedWhy', { why: aboutError })}
                </Txt>
              ) : null}
              <PrimaryBtn
                label={aboutBusy ? t('settings.about.saving') : t('settings.about.save')}
                onPress={saveAboutSheet}
                disabled={aboutBusy}
                style={s.aboutSave}
              />
            </ScrollView>
          </SheetCard>
        </KeyboardAvoidingView>
      </Modal>
      <MochiTheaterModal visible={theaterOpen} onClose={() => setTheaterOpen(false)} />
    </ScreenShell>
  )
}

const makeS = () => StyleSheet.create({
  frame: { flex: 1, backgroundColor: C.bg },
  content: { paddingBottom: 32 },
  pressed: { opacity: 0.7 },
  rowDisabled: { opacity: 0.6 },
  // Rows here are icon + label only (no subtitles), so they run taller than
  // the kit's 42dp default and carry more inner room.
  rowTall: { minHeight: 54, paddingVertical: 12, paddingHorizontal: 12, gap: 12 },

  // Connection card
  hero: { padding: 12, marginBottom: 4 },
  heroConnected: { backgroundColor: C.greenTint, borderColor: C.greenBorder },
  heroConnecting: { backgroundColor: C.amberSoft, borderColor: C.amberBorder },
  heroDown: { backgroundColor: C.redSoft, borderColor: C.redBorder },
  heroTop: { alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 3 },
  heroHost: { flexShrink: 1 },
  heroSub: { lineHeight: 15 },
  heroErr: { marginTop: 4, lineHeight: 14 },
  heroActions: { marginTop: 10 },
  heroBtn: { flex: 1 },

  // Appearance cards (2-column swatch grid)
  themeGrid: { flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  themeCard: { flexBasis: '47%', flexGrow: 1, marginBottom: 0, padding: 10, gap: 4 },
  themeCardOn: { borderColor: C.accent },
  themeHead: { alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 2 },
  themeSwatches: { alignItems: 'center', gap: 4 },
  themeSwatch: { width: 12, height: 12, borderRadius: 6, borderWidth: 1, borderColor: C.borderStrong },
  themeName: { marginTop: 1 },

  aboutCounts: { marginTop: 8, marginHorizontal: 6 },

  // Footer card
  footer: { alignItems: 'center', gap: 5, marginTop: 14, paddingVertical: 14 },
  footerBrand: { alignItems: 'center', gap: 8 },
  footerSub: { marginTop: 1 },
  footerLinks: { alignItems: 'center', gap: 10, marginTop: 6 },
  footerBar: { width: 1, height: 14, backgroundColor: C.borderStrong },

  // Sheets
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  sheetCard: { paddingBottom: 26 },
  sheetHead: { alignItems: 'flex-start', gap: 8, marginBottom: 4 },
  sheetHeadBody: { flex: 1, minWidth: 0 },
  sheetHint: { lineHeight: 14, marginBottom: 8 },
  langRow: {
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderRadius: 10,
    marginTop: 4,
  },
  langRowOn: { backgroundColor: C.accentSoft },
  thinkerRowOn: { borderColor: C.accent, borderWidth: 1 },
  thinkerStatusRow: { alignItems: 'center', gap: 8, marginTop: 12 },
  thinkerStatusText: { flex: 1, lineHeight: 16 },
  thinkerError: { marginTop: 10, lineHeight: 16 },
  // About-me sheet
  aboutForm: { marginTop: 4 },
  aboutLabel: { marginTop: 10, marginBottom: 4 },
  aboutError: { marginTop: 8, lineHeight: 14 },
  aboutSave: { marginTop: 14 },
})
