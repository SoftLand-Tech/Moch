import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useFocusEffect, router } from 'expo-router'
import { View, FlatList, StyleSheet, Pressable, Modal, ScrollView, Linking, Image } from 'react-native'
import { KeyboardAvoidingView, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller'
import Animated, { useAnimatedStyle } from 'react-native-reanimated'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useStore } from '@nanostores/react'
import { ScreenShell } from '../../src/components/ScreenShell'
import { MochiMark } from '../../src/components/MochiMark'
import { showAlert } from '../../src/components/AlertDialog'
import { log } from '../../src/lib/log'
import { Icon } from '../../src/components/Icon'
import { C, useStyles } from '../../src/lib/theme'
import { tr, useDir, useT } from '../../src/lib/strings'
import {
  Accordion,
  DataChip,
  Dot,
  Elev,
  Field,
  GhostBtn,
  HeaderButton,
  IconTile,
  InfoRow,
  NestedCard,
  OptionCard,
  PrimaryBtn,
  SectionLabel,
  Segmented,
  SheetBackdrop,
  SheetCard,
  SheetGrabber,
  SheetHeader,
  Spinner,
  Tag,
  Txt,
  type DotKind,
} from '../../src/components/ui'
import { connConfig } from '../../src/lib/gateway'
import { thinkerAtom } from '../../src/lib/thinker'
import { disarmTabWatch, openInAppBrowserTab } from '../../src/lib/openInBrowser'
import { switchTab } from '../../src/lib/browserRelay'
import {
  mcpServers, mcpRuntime, mcpCatalog, mcpUnsupported, mcpLoading, catalogLoading, mcpListError,
  connectorsOnline, connectConnectorsBackend, initMcpCache, mcpLiveReady,
  loadMcpServers, loadMcpCatalog, refreshMcpRuntime, installCatalogServer, installMcpPack, addCustomServer,
  removeMcpServer, testMcpServer, saveMcpApiKey, reloadAgentMcp, retryPackReload,
  startMcpOauth, pollMcpOauth, cancelMcpOauth,
  type McpServer, type McpRuntime, type McpTestResult,
} from '../../src/lib/mcpState'
import { MCP_LOGOS } from '../../src/lib/mcpLogos'
import {
  KEYLESS_RESEARCH_PACK,
  MCP_STARTER_PACKS,
  classifyPackInstallResult,
  collectActiveMcpNames,
  collectDisabledMcpNames,
  collectInstalledMcpNames,
  getKeylessResearchStatus,
  getPackInstallState,
  type McpPackId,
} from '../../src/lib/mcpPacks'

/**
 * Connectors — manage the agent's MCP servers from the phone. The gateway's
 * `mcp.*` RPCs are the same surface as `hermes mcp` on the machine, so
 * everything done here lands in that machine's config.yaml / .env — the app
 * holds no connector state of its own.
 *
 * Redesign (showcase `#connectors/yours` · `#connectors/browse` ·
 * `#connectors/detail`): search + "+ Add", a Yours | Browse switch, server
 * option cards with a brand (or letter) lead, one status sentence and a
 * transport tag; a catalog accordion of nested cards with the Install action
 * and the API-key tag; and the server detail / add / API-key sheets rebuilt on
 * the shared sheet kit. Every behavior is unchanged: refresh-on-focus + 5s
 * runtime poll, the deduped refresh, OAuth sign-in/poll/cancel, API-key save,
 * tool tester, remove confirm, custom-server form, desktop-only flags, the
 * offline and unsupported states, and the BUG-133 keyboard-avoidance patterns
 * (kbPad on the lists, RNKC KeyboardAvoidingView as every sheet Modal's
 * full-screen root).
 */

// ── Status line ─────────────────────────────────────────────────────────────

type StatusInfo = { key: string; vars?: Record<string, string | number>; color: string; dot: DotKind }

/**
 * Running-state line under a server name — from cached runtime, never a probe.
 * Returns a translation key (+ vars) so the caller translates at render time.
 */
function statusOf(
  srv: McpServer,
  rt?: { status?: string; error?: string; tools?: number },
): StatusInfo {
  if (srv.auth === 'oauth' && srv.oauth_tokens_present === false) {
    return { key: 'connectors.status.oauthNeeded', color: C.amber, dot: 'amber' }
  }
  if (!srv.enabled) return { key: 'connectors.status.disabled', color: C.textFaint, dot: 'idle' }
  switch (rt?.status) {
    case 'connected':
      return rt.tools
        ? { key: 'connectors.status.connectedTools', vars: { n: rt.tools }, color: C.greenSoft, dot: 'green' }
        : { key: 'connectors.status.connected', color: C.greenSoft, dot: 'green' }
    case 'connecting':
      return { key: 'connectors.status.connecting', color: C.textFaint, dot: 'idle' }
    case 'failed':
      return rt.error
        ? { key: 'connectors.status.failedWhy', vars: { why: rt.error }, color: C.red, dot: 'red' }
        : { key: 'connectors.status.failed', color: C.red, dot: 'red' }
    // Registered but not spawned: the process starts on first use.
    case 'lazy':
      return rt.tools
        ? { key: 'connectors.status.lazyTools', vars: { n: rt.tools }, color: C.textDim, dot: 'idle' }
        : { key: 'connectors.status.lazy', color: C.textDim, dot: 'idle' }
    default:
      return { key: 'connectors.status.notRunning', color: C.textFaint, dot: 'idle' }
  }
}

/**
 * Command-transport server (npx/uvx/local binary). The embedded gateway
 * can't spawn child processes on Android (same limitation as
 * slash_worker_bridge), so while paired to the loopback host these run on
 * the computer only.
 */
function isCommandServer(srv: McpServer): boolean {
  return srv.transport === 'stdio' || !!srv.command
}

/** The gateway's loopback OAuth callback — the sign-in return trip. */
const OAUTH_CALLBACK_RE =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/callback(?:[/?#]|$)/

// ── Server lead: bundled brand mark, else the mockup's letter tile ─────────

function ServerLead({ name, size }: { name: string; size: number }) {
  const src = MCP_LOGOS[name.trim().toLowerCase()]
  if (src) return <Image source={src} resizeMode="contain" style={{ width: size, height: size }} />
  const letter = name.replace(/[^a-z0-9]/gi, '').charAt(0).toUpperCase() || '?'
  return <IconTile letter={letter} size={size >= 32 ? 'lg' : size >= 26 ? 'md' : 'sm'} />
}

function PackIconStack({ servers, size = 24 }: { servers: readonly string[]; size?: number }) {
  const s = useStyles(makeS)
  const dir = useDir()
  const radius = Math.max(6, Math.round(size * 0.28))
  return (
    <View style={[s.iconStack, { flexDirection: dir.row }]}>
      {servers.map((name, i) => (
        <View
          key={name}
          style={[
            s.iconStackItem,
            {
              width: size,
              height: size,
              borderRadius: radius,
              zIndex: servers.length - i,
            },
            i > 0 ? (dir.rtl ? { marginRight: -7 } : { marginLeft: -7 }) : null,
          ]}
        >
          <ServerLead name={name} size={size - 3} />
        </View>
      ))}
    </View>
  )
}

// ── Form error (validation key, or a raw RPC message) ──────────────────────

type FormError = { key: string } | { text: string }

function errText(err: FormError, t: (key: string) => string): string {
  return 'key' in err ? t(err.key) : err.text
}

// ── Screen ──────────────────────────────────────────────────────────────────

export default function Connectors() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  // BUG-133: chat-pad pattern on the LISTS only — the filter field stays
  // top-anchored while the results viewport ends at the keyboard's top edge.
  const kb = useReanimatedKeyboardAnimation()
  const kbPad = useAnimatedStyle(() => ({ paddingBottom: -kb.height.value }))
  const thinker = useStore(thinkerAtom)
  const online = useStore(connectorsOnline)
  const [connectorError, setConnectorError] = useState<string | null>(null)
  const unsupported = useStore(mcpUnsupported)
  const servers = useStore(mcpServers)
  const runtime = useStore(mcpRuntime)
  const catalog = useStore(mcpCatalog)
  const loading = useStore(mcpLoading)
  const catLoading = useStore(catalogLoading)
  const listError = useStore(mcpListError)
  const liveReady = useStore(mcpLiveReady)
  const connCfg = useStore(connConfig)
  /** Loopback pairing → the embedded gateway runs on this phone's machine. */
  const loopbackHost = !!connCfg?.host && connCfg.host.startsWith('127.0.0.1')
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<'yours' | 'browse'>('yours')
  const [browseOpen, setBrowseOpen] = useState(true)
  const [open, setOpen] = useState<McpServer | null>(null)
  const [adding, setAdding] = useState(false)
  /** Post-install key prompt: the server name awaiting an API key. */
  const [keyFor, setKeyFor] = useState<string | null>(null)
  /** Post-install OAuth sign-in: the freshly installed server to open + sign in. */
  const [autoOAuthName, setAutoOAuthName] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null) // installing catalog entry name
  const [busyPack, setBusyPack] = useState<McpPackId | null>(null)
  /**
   * Packs whose servers installed but whose agent reload failed (or is still
   * pending). Cards for these stay in a "reload needed / retry" state instead
   * of painting Installed/Active, and the result dialog offers the same
   * one-tap reload retry as the post-install prompt.
   */
  const [reloadPendingPacks, setReloadPendingPacks] = useState<Record<string, string>>({})
  const [retryingPack, setRetryingPack] = useState<McpPackId | null>(null)
  const ocMcpSyncedRef = useRef(false)

  // BUG-118: mcpState has no fetch dedup, so collapse concurrent refresh()
  // callers (mount effect, focus effect, pull-to-refresh, error Retry) into
  // one in-flight pass instead of stacking duplicate catalog/server fetches.
  const refreshingRef = useRef(false)
  const refresh = useCallback(() => {
    if (!online || refreshingRef.current) return
    refreshingRef.current = true
    void (async () => {
      try {
        await Promise.all([loadMcpServers(), loadMcpCatalog()])
      } finally {
        refreshingRef.current = false
      }
    })()
  }, [online])

  // Refresh on mount and whenever the gateway (re)connects — `online`
  // flips true on reconnect, so the effect below re-runs `refresh`.
  useEffect(() => {
    void initMcpCache()
    refresh()
  }, [refresh])

  // OpenCode reads opencode.json only at server start. Once the dedicated
  // connector backend is online, sync Hermes' existing servers into the
  // shared registry + project them, then restart OpenCode once so it sees
  // servers that existed before the hub did (e.g. an earlier Vercel login).
  useEffect(() => {
    if (thinker !== 'opencode' || !online || ocMcpSyncedRef.current) return
    ocMcpSyncedRef.current = true
    void reloadAgentMcp().catch((err) => {
      log('warn', 'mcp', `OpenCode MCP sync/restart failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }, [thinker, online])

  // OpenCode mode keeps its chat transport off the Hermes gateway, but the
  // Connectors screen owns a dedicated gateway channel for the shared MCP hub
  // + catalog. Start/provision it while this screen is focused; Moch mode
  // already uses the normal connection.
  useFocusEffect(
    useCallback(() => {
      if (thinker !== 'opencode' || online || connectorError) return
      void connectConnectorsBackend().catch((err) => {
        setConnectorError(err instanceof Error ? err.message : String(err))
      })
    }, [thinker, online, connectorError]),
  )

  // Live statuses: `mcp.servers.status` is cached-only, so poll it lightly
  // (one RPC) while the tab is VISIBLE — useFocusEffect, not useEffect:
  // expo-router tabs stay mounted after first visit (the BUG-055 premise),
  // so a mount-scoped interval would keep firing app-wide for the whole
  // session. Focus-scoped: starts on focus, torn down on blur/unmount.
  useFocusEffect(
    useCallback(() => {
      if (!online) return
      // BUG-118: tabs stay mounted (BUG-055), so the mount effect above never
      // re-runs after the first visit — refetch catalog + servers on every
      // focus too, or the screen shows stale state on return. The in-flight
      // guard in `refresh` collapses the double call on the first focus.
      refresh()
      void refreshMcpRuntime()
      const id = setInterval(() => { void refreshMcpRuntime() }, 5_000)
      return () => clearInterval(id)
    }, [online, refresh]),
  )

  const serverList = useMemo(() => {
    const q = query.trim().toLowerCase()
    return servers
      .filter((x) => !q || x.name.toLowerCase().includes(q) || (x.url ?? '').toLowerCase().includes(q) || (x.command ?? '').toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [servers, query])

  const catalogList = useMemo(() => {
    const q = query.trim().toLowerCase()
    return catalog
      .filter((x) => !q || x.name.toLowerCase().includes(q) || x.description.toLowerCase().includes(q))
      .sort((a, b) => Number(a.installed) - Number(b.installed) || a.name.localeCompare(b.name))
  }, [catalog, query])

  const installedNames = useMemo(
    () => collectInstalledMcpNames(servers, catalog),
    [servers, catalog],
  )
  const disabledNames = useMemo(() => collectDisabledMcpNames(servers), [servers])
  const activeNames = useMemo(
    () => collectActiveMcpNames(servers, catalog),
    [servers, catalog],
  )
  const researchState = useMemo(
    () => getPackInstallState(KEYLESS_RESEARCH_PACK.servers, installedNames, disabledNames),
    [installedNames, disabledNames],
  )
  const researchActiveCount = useMemo(
    () => KEYLESS_RESEARCH_PACK.servers.filter((name) => activeNames.has(name)).length,
    [activeNames],
  )
  const researchStatus = useMemo(
    () => getKeylessResearchStatus(activeNames),
    [activeNames],
  )

  /** Config changed — offer the one-tap `/reload-mcp` so the running agent picks it up. */
  const offerReload = useCallback(async (what: string) => {
    const reloadLabel = tr('connectors.alert.reload.reload')
    const btn = await showAlert(what, tr('connectors.alert.reload.body'), [
      { text: tr('connectors.alert.reload.notNow'), style: 'cancel' },
      { text: reloadLabel, style: 'default' },
    ])
    if (btn.text !== reloadLabel) return
    try {
      await reloadAgentMcp()
      void loadMcpServers()
    } catch (err) {
      void showAlert(tr('connectors.alert.reloadFailed'), err instanceof Error ? err.message : String(err))
    }
  }, [])

  /**
   * Retry the agent reload for a pack whose servers installed but whose
   * reload failed. On success clear the pending state and refresh; on failure
   * keep the pack marked reload-pending and show the error again.
   */
  const retryPackReloadAction = useCallback(async (packId: McpPackId) => {
    setRetryingPack(packId)
    try {
      await retryPackReload()
      setReloadPendingPacks((prev) => {
        if (!(packId in prev)) return prev
        const next = { ...prev }
        delete next[packId]
        return next
      })
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      setReloadPendingPacks((prev) => ({ ...prev, [packId]: why }))
      void showAlert(tr('connectors.alert.reloadFailed'), why)
    } finally {
      setRetryingPack(null)
    }
  }, [])

  // Keep the selected server snapshot fresh across refreshes (e.g. OAuth
  // approval flips oauth_tokens_present so the sheet shows signed-in).
  useEffect(() => {
    if (!open) return
    const fresh = servers.find((x) => x.name === open.name)
    if (!fresh) return
    if (
      fresh.oauth_tokens_present !== open.oauth_tokens_present ||
      fresh.enabled !== open.enabled ||
      fresh.auth !== open.auth ||
      fresh.url !== open.url ||
      fresh.command !== open.command
    ) {
      setOpen(fresh)
    }
  }, [servers, open])

  const clearAutoOAuth = useCallback(() => setAutoOAuthName(null), [])

  // OAuth approval changes the projected headers/presence; in OpenCode mode
  // push that into opencode.json and restart OpenCode right away.
  const onAuthChanged = useCallback(() => {
    void loadMcpServers()
    void loadMcpCatalog()
    if (thinker === 'opencode') {
      void reloadAgentMcp().catch((err) => {
        log('warn', 'mcp', `OpenCode MCP reload after auth failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
  }, [thinker])

  const install = useCallback(async (name: string, requires: string[]) => {
    setBusy(name)
    try {
      await installCatalogServer(name)
      await loadMcpServers()
      void loadMcpCatalog()
      const installed = mcpServers.get().find((x) => x.name === name)
      if (installed && installed.auth === 'oauth' && installed.oauth_tokens_present === false) {
        // OAuth catalog entry: open the sheet and start the in-app-browser
        // sign-in by default; the loopback callback completes the token flow.
        setOpen(installed)
        setAutoOAuthName(name)
      } else if (requires.length > 0) {
        void showAlert(
          tr('connectors.alert.installed', { name }),
          tr('connectors.alert.installedNeedsKey', { keys: requires.join(', ') }),
        )
        setKeyFor(name)
      } else {
        void offerReload(tr('connectors.alert.installed', { name }))
      }
    } catch (err) {
      void showAlert(tr('connectors.alert.installFailed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }, [offerReload])

  const installPack = useCallback(async (packId: McpPackId, title: string) => {
    setBusyPack(packId)
    try {
      const res = await installMcpPack(packId)
      const report = classifyPackInstallResult(res)
      const installedStr = report.installed.join(', ')
      const failedStr = report.failed.map((f) => f.name).join(', ')

      // Servers installed but the running agent did not reload: keep the pack
      // in a failed-reload state so its card does not read Installed/Active,
      // and offer a one-tap retry that reloads + refreshes.
      if (report.reloadFailed) {
        setReloadPendingPacks((prev) => ({ ...prev, [packId]: report.reloadError ?? 'reload failed' }))
      }

      const retryLabel = tr('connectors.alert.reload.reload')
      const notNowLabel = tr('connectors.alert.reload.notNow')
      const retryButtons = [
        { text: notNowLabel, style: 'cancel' as const },
        { text: retryLabel, style: 'default' as const },
      ]

      switch (report.kind) {
        case 'all-failed':
          void showAlert(
            tr('connectors.alert.installFailed'),
            tr('connectors.alert.packFailedBody', { failed: failedStr }),
          )
          break
        case 'partial-reload-failed': {
          // P1: partial install AND reload failure must surface together.
          const body =
            tr('connectors.alert.packPartialBody', { installed: installedStr, failed: failedStr }) +
            '\n\n' +
            tr('connectors.alert.packReloadFailedBody', { installed: installedStr, why: report.reloadError ?? '' })
          const btn = await showAlert(
            tr('connectors.alert.packPartialReloadFailed', { name: title }),
            body,
            retryButtons,
          )
          if (btn.text === retryLabel) void retryPackReloadAction(packId)
          break
        }
        case 'partial':
          void showAlert(
            tr('connectors.alert.packPartial', { name: title }),
            tr('connectors.alert.packPartialBody', { installed: installedStr, failed: failedStr }),
          )
          break
        case 'reload-failed': {
          const btn = await showAlert(
            tr('connectors.alert.reloadFailed'),
            tr('connectors.alert.packReloadFailedBody', { installed: installedStr, why: report.reloadError ?? '' }),
            retryButtons,
          )
          if (btn.text === retryLabel) void retryPackReloadAction(packId)
          break
        }
        case 'ready':
          setReloadPendingPacks((prev) => {
            if (!(packId in prev)) return prev
            const next = { ...prev }
            delete next[packId]
            return next
          })
          void showAlert(
            tr('connectors.alert.packReady', { name: title }),
            tr('connectors.alert.packReadyBody', { installed: installedStr }),
          )
          break
        default:
          break
      }
    } catch (err) {
      void showAlert(tr('connectors.alert.installFailed'), err instanceof Error ? err.message : String(err))
    } finally {
      setBusyPack(null)
    }
  }, [retryPackReloadAction])

  const onRemoved = useCallback((name: string) => {
    setOpen(null)
    void offerReload(tr('connectors.alert.removed', { name }))
  }, [offerReload])

  if (unsupported) {
    return (
      <SafeAreaView style={s.safe} edges={['bottom']}>
        <ScreenShell title={t('connectors.title')} showBrand>
          <View style={s.unsupported}>
            <MochiMark size={64} mood="sleepy" />
            <Txt size={16} weight="700" center style={s.unsupportedTitle}>
              {t('connectors.unsupported.title')}
            </Txt>
            <Txt size={12.5} color={C.textDim} center style={s.unsupportedBody}>
              {t('connectors.unsupported.body')}
            </Txt>
          </View>
        </ScreenShell>
      </SafeAreaView>
    )
  }

  const contentOnline = online || thinker === 'opencode'
  const showCurated = !query.trim()
  const anyBusy = busy !== null || busyPack !== null
  // Pack/research taps are gated until the live server list + catalog have
  // loaded for the current channel. Acting on the disk snapshot or the bundled
  // catalog during cold start / OpenCode connector startup can re-install
  // already-installed servers, re-enable a server the user disabled, or
  // overwrite custom headers. mcpState also force-refreshes before install.
  const packStateStale = contentOnline && !liveReady
  const packActionDisabled = anyBusy || packStateStale || (!online && thinker !== 'opencode')
  const researchReloadError = reloadPendingPacks[KEYLESS_RESEARCH_PACK.id]
  const researchReloadPending = researchReloadError !== undefined
  const researchTitle = t(KEYLESS_RESEARCH_PACK.titleKey)
  const researchBadge = researchReloadPending
    ? { kind: 'amber' as const, label: t('connectors.packs.reloadNeeded') }
    : researchStatus === 'active'
      ? { kind: 'green' as const, label: t('connectors.research.statusActive') }
      : researchStatus === 'partial'
        ? { kind: 'amber' as const, label: t('connectors.research.statusPartial', { n: researchActiveCount }) }
        : { kind: 'gray' as const, label: t('connectors.research.statusOff') }

  const keylessResearchCard = showCurated ? (
    <Elev style={[s.researchCard, researchStatus === 'active' && s.researchCardActive]}>
      <View style={[s.researchHead, { flexDirection: dir.row }]}>
        <IconTile name={KEYLESS_RESEARCH_PACK.icon} size="sm" />
        <Txt size={13.5} weight="700" numberOfLines={1} style={s.grow}>
          {researchTitle}
        </Txt>
        <Tag kind={researchBadge.kind}>{researchBadge.label}</Tag>
      </View>
      <Txt size={11.5} color={C.textDim} style={s.researchBody}>
        {t(KEYLESS_RESEARCH_PACK.subtitleKey)}
      </Txt>
      <View style={[s.researchFoot, { flexDirection: dir.row }]}>
        <PackIconStack servers={KEYLESS_RESEARCH_PACK.servers} size={26} />
        <Txt size={10.5} color={C.textFaint} numberOfLines={1} style={s.grow}>
          {researchReloadPending
            ? t('connectors.packs.reloadPendingHint')
            : researchState.complete && researchStatus !== 'active'
              ? t('connectors.research.disabledHint')
              : t('connectors.packs.badge')}
        </Txt>
        {busyPack === KEYLESS_RESEARCH_PACK.id ? (
          <View style={[s.packBusyRow, { flexDirection: dir.row }]}>
            <Spinner size="small" color={C.accentText} />
            <Txt size={11} color={C.textDim}>{t('connectors.packs.installing')}</Txt>
          </View>
        ) : retryingPack === KEYLESS_RESEARCH_PACK.id ? (
          <View style={[s.packBusyRow, { flexDirection: dir.row }]}>
            <Spinner size="small" color={C.accentText} />
            <Txt size={11} color={C.textDim}>{t('connectors.packs.reloading')}</Txt>
          </View>
        ) : researchReloadPending ? (
          <PrimaryBtn
            small
            onPress={() => void retryPackReloadAction(KEYLESS_RESEARCH_PACK.id)}
            accessibilityLabel={t('connectors.packs.reloadRetryA11y', { name: researchTitle })}
          >
            <Txt size={11} weight="600" color={C.onAccent}>{t('connectors.packs.reloadRetry')}</Txt>
          </PrimaryBtn>
        ) : researchStatus === 'active' && !packStateStale ? (
          <View style={[s.packDoneRow, { flexDirection: dir.row }]}>
            <Icon name="check" size={14} color={C.greenSoft} />
            <Txt size={11} weight="600" color={C.greenSoft}>{t('connectors.research.statusActive')}</Txt>
          </View>
        ) : researchState.complete ? (
          <GhostBtn
            small
            onPress={() => setTab('yours')}
            accessibilityLabel={t('connectors.research.viewYours')}
          >
            <Txt size={11} weight="600" color={C.text}>{t('connectors.research.viewYours')}</Txt>
          </GhostBtn>
        ) : (
          <PrimaryBtn
            small
            onPress={() => void installPack(KEYLESS_RESEARCH_PACK.id, researchTitle)}
            disabled={packActionDisabled}
            accessibilityLabel={t('connectors.research.enableA11y')}
          >
            <Txt size={11} weight="600" color={C.onAccent}>
              {packStateStale
                ? t('connectors.packs.loadingState')
                : researchState.installedCount > 0
                  ? t('connectors.research.finish', { n: researchState.missing.length })
                  : t('connectors.research.enable')}
            </Txt>
          </PrimaryBtn>
        )}
      </View>
    </Elev>
  ) : null

  const starterPacksStrip = showCurated ? (
    <View style={s.packsBlock}>
      <SectionLabel icon="package" count={MCP_STARTER_PACKS.length}>
        {t('connectors.packs.label')}
      </SectionLabel>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={[s.packStrip, { flexDirection: dir.row }]}
      >
        {MCP_STARTER_PACKS.map((pack) => {
          const state = getPackInstallState(pack.servers, installedNames, disabledNames)
          const title = t(pack.titleKey)
          const isBusy = busyPack === pack.id
          const isRetrying = retryingPack === pack.id
          const reloadError = reloadPendingPacks[pack.id]
          const reloadPending = reloadError !== undefined
          // A pack only reads fully done when every server is installed AND
          // the agent reload succeeded. A failed reload keeps it in retry state.
          const isDone = state.complete && !reloadPending && !packStateStale
          return (
            <Elev key={pack.id} style={[s.packCard, isDone && s.packCardDone]}>
              <View style={[s.packTopRow, { flexDirection: dir.row }]}>
                <PackIconStack servers={pack.servers} size={24} />
                <View style={s.grow} />
                {isDone ? (
                  <View style={[s.packCheckCircle, { backgroundColor: C.greenTint }]}>
                    <Icon name="check" size={12} color={C.greenSoft} />
                  </View>
                ) : (
                  <Icon name={pack.icon} size={14} color={C.textFaint} />
                )}
              </View>
              <Txt size={13} weight="700" numberOfLines={1}>{title}</Txt>
              <Txt size={11} color={C.textDim} numberOfLines={1}>{t(pack.subtitleKey)}</Txt>
              <Txt size={10} color={C.textFaint} numberOfLines={1}>
                {reloadPending ? t('connectors.packs.reloadNeeded') : t('connectors.packs.badge')}
              </Txt>
              <View style={s.packFoot}>
                {isBusy ? (
                  <View style={[s.packBusyRow, { flexDirection: dir.row }]}>
                    <Spinner size="small" color={C.accentText} />
                    <Txt size={11} color={C.textDim}>{t('connectors.packs.installing')}</Txt>
                  </View>
                ) : isRetrying ? (
                  <View style={[s.packBusyRow, { flexDirection: dir.row }]}>
                    <Spinner size="small" color={C.accentText} />
                    <Txt size={11} color={C.textDim}>{t('connectors.packs.reloading')}</Txt>
                  </View>
                ) : reloadPending ? (
                  <PrimaryBtn
                    small
                    onPress={() => void retryPackReloadAction(pack.id)}
                    accessibilityLabel={t('connectors.packs.reloadRetryA11y', { name: title })}
                    style={s.packBtn}
                  >
                    <Txt size={11} weight="600" color={C.onAccent}>{t('connectors.packs.reloadRetry')}</Txt>
                  </PrimaryBtn>
                ) : isDone ? (
                  <View style={[s.packDoneRow, { flexDirection: dir.row }]}>
                    <Icon name="check" size={13} color={C.greenSoft} />
                    <Txt size={11} weight="600" color={C.greenSoft}>{t('connectors.packs.installed')}</Txt>
                  </View>
                ) : (
                  <PrimaryBtn
                    small
                    onPress={() => void installPack(pack.id, title)}
                    disabled={packActionDisabled}
                    accessibilityLabel={t('connectors.packs.installA11y', { name: title })}
                    style={s.packBtn}
                  >
                    <Txt size={11} weight="600" color={C.onAccent}>
                      {packStateStale
                        ? t('connectors.packs.loadingState')
                        : state.installedCount > 0
                          ? t('connectors.packs.installCount', { n: state.missing.length })
                          : t('common.install')}
                    </Txt>
                  </PrimaryBtn>
                )}
              </View>
            </Elev>
          )
        })}
      </ScrollView>
    </View>
  ) : null

  // Never block the screen behind backend startup: cached servers / the
  // bundled catalog paint immediately, and the live refresh replaces them
  // when the dedicated connector gateway answers.
  const emptyYours = loading || listError
    ? null
    : contentOnline
      ? query
        ? <Txt size={12.5} color={C.textFaint} center style={s.emptyText}>{t('connectors.empty.noMatches')}</Txt>
        : (
          <View style={s.emptyState}>
            <MochiMark size={56} />
            <Txt size={12.5} color={C.textFaint} center>{t('connectors.empty.noServers')}</Txt>
          </View>
        )
      : <Txt size={12.5} color={C.textFaint} center style={s.emptyText}>{t('common.offline')}</Txt>

  const emptyBrowse = (catLoading && !catalogList.length)
    ? null
    : contentOnline
      ? query
        ? <Txt size={12.5} color={C.textFaint} center style={s.emptyText}>{t('connectors.empty.noMatches')}</Txt>
        : <Txt size={12.5} color={C.textFaint} center style={s.emptyText}>{t('connectors.empty.browse')}</Txt>
      : <Txt size={12.5} color={C.textFaint} center style={s.emptyText}>{t('common.offline')}</Txt>

  return (
    <SafeAreaView style={s.safe} edges={['bottom']}>
      <ScreenShell title={t('connectors.title')} showBrand>
        {/* Search + Add */}
        <View style={[s.searchRow, { flexDirection: dir.row }]}>
          <Field
            value={query}
            onChangeText={setQuery}
            placeholder={t('connectors.searchPlaceholder')}
            autoCorrect={false}
            accessibilityLabel={t('common.filter')}
            wrapStyle={s.searchWrap}
          />
          <PrimaryBtn
            onPress={() => setAdding(true)}
            accessibilityLabel={t('connectors.addA11y')}
            style={s.addBtn}
          >
            <Txt size={12.5} weight="600" color={C.onAccent}>{`+ ${t('common.add')}`}</Txt>
          </PrimaryBtn>
        </View>

        {/* Yours (n) | Browse */}
        <Segmented
          options={[
            { key: 'yours', label: t('connectors.tab.yours', { n: servers.length }) },
            { key: 'browse', label: t('connectors.tab.browse') },
          ]}
          value={tab}
          onChange={setTab}
          style={s.segmented}
        />

        {connectorError ? (
          <Elev style={[s.errBanner, { flexDirection: dir.row }]}>
            <Icon name="triangle-alert" size={14} color={C.amber} />
            <Txt size={11.5} color={C.textDim} numberOfLines={2} style={s.errBannerText}>
              {t('connectors.error.load', { why: connectorError })}
            </Txt>
            <Pressable
              onPress={() => {
                setConnectorError(null)
                void connectConnectorsBackend().catch((err) => {
                  setConnectorError(err instanceof Error ? err.message : String(err))
                })
              }}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('connectors.error.retryA11y')}
            >
              <Txt size={12.5} weight="700" color={C.accent}>{t('common.retry')}</Txt>
            </Pressable>
          </Elev>
        ) : null}

        {listError ? (
          <Elev style={[s.errBanner, { flexDirection: dir.row }]}>
            <Icon name="triangle-alert" size={14} color={C.amber} />
            <Txt size={11.5} color={C.textDim} numberOfLines={2} style={s.errBannerText}>
              {t('connectors.error.load', { why: listError })}
            </Txt>
            <Pressable
              onPress={refresh}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('connectors.error.retryA11y')}
            >
              <Txt size={12.5} weight="700" color={C.accent}>{t('common.retry')}</Txt>
            </Pressable>
          </Elev>
        ) : null}

        {tab === 'yours' ? (
          // Distinct keys: without them React reconciles the two lists into
          // one instance across the tab switch, and the column config can't
          // change on the fly (RN throws).
          <Animated.View style={[s.kbListWrap, kbPad]}>
            <FlatList
              key="yours"
              data={serverList}
              keyExtractor={(x) => x.name}
              keyboardShouldPersistTaps="handled"
              refreshing={loading && online}
              onRefresh={refresh}
              contentContainerStyle={s.listContent}
              ListHeaderComponent={keylessResearchCard}
              ListEmptyComponent={emptyYours}
              renderItem={({ item }) => {
                const st = statusOf(item, runtime[item.name])
                const desktopOnly = loopbackHost && isCommandServer(item)
                return (
                  <OptionCard
                    lead={<ServerLead name={item.name} size={28} />}
                    title={item.name}
                    subtitle={t(st.key, st.vars)}
                    onPress={() => setOpen(item)}
                    end={
                      <>
                        {desktopOnly ? <Tag kind="amber">{t('connectors.desktopOnly')}</Tag> : null}
                        <Tag kind="gray">{item.transport.toUpperCase()}</Tag>
                        <Icon name={dir.icon.forward} size={18} color={C.textDim} />
                      </>
                    }
                  />
                )
              }}
            />
          </Animated.View>
        ) : (
          <Animated.View style={[s.kbListWrap, kbPad]}>
            <FlatList
              key="browse"
              data={catalogList.length ? ['catalog'] : []}
              keyExtractor={(x) => x}
              contentContainerStyle={s.browseContent}
              keyboardShouldPersistTaps="handled"
              refreshing={catLoading && online}
              onRefresh={refresh}
              ListHeaderComponent={
                <>
                  {keylessResearchCard}
                  {starterPacksStrip}
                  <SectionLabel icon="layout-grid">{t('connectors.tab.browse')}</SectionLabel>
                </>
              }
              ListEmptyComponent={emptyBrowse}
              renderItem={() => (
                <Accordion
                  lead={<IconTile name="layout-grid" size="sm" />}
                  title={t('connectors.browse.catalog')}
                  count={catalogList.length}
                  open={browseOpen}
                  onToggle={() => setBrowseOpen((v) => !v)}
                >
                  {catalogList.map((item) => (
                    <NestedCard
                      key={item.name}
                      lead={<ServerLead name={item.name} size={24} />}
                      title={
                        <View style={[s.nestedTitle, { flexDirection: dir.row }]}>
                          <Txt size={13} weight="600" numberOfLines={1} style={s.nestedName}>{item.name}</Txt>
                          {item.requires.length > 0 ? (
                            <Tag kind="gray">{t('connectors.apiKeyTag')}</Tag>
                          ) : null}
                        </View>
                      }
                      end={
                        item.installed ? (
                          <Tag kind="green" accessibilityLabel={t('connectors.browse.installed')}>{t('connectors.browse.installed')}</Tag>
                        ) : busy === item.name ? (
                          <Spinner size="small" color={C.accentText} />
                        ) : (
                          <PrimaryBtn
                            small
                            onPress={() => void install(item.name, item.requires)}
                            disabled={anyBusy}
                            accessibilityLabel={t('connectors.browse.installA11y', { name: item.name })}
                          >
                            <Txt size={11} weight="600" color={C.onAccent}>{t('common.install')}</Txt>
                          </PrimaryBtn>
                        )
                      }
                    />
                  ))}
                </Accordion>
              )}
            />
          </Animated.View>
        )}
      </ScreenShell>

      <ServerSheet
        server={open}
        runtime={open ? runtime[open.name] : undefined}
        desktopOnly={loopbackHost && !!open && isCommandServer(open)}
        autoSignIn={!!open && autoOAuthName === open.name}
        onAutoSignInHandled={clearAutoOAuth}
        onClose={() => setOpen(null)}
        onChanged={onAuthChanged}
        onRemoved={onRemoved}
        onNeedKey={(name) => setKeyFor(name)}
      />

      <AddSheet
        open={adding}
        onClose={() => setAdding(false)}
        onAdded={async (name) => {
          setAdding(false)
          await loadMcpServers()
          void loadMcpCatalog()
          void offerReload(tr('connectors.alert.added', { name }))
        }}
      />

      <KeySheet
        name={keyFor}
        onClose={() => setKeyFor(null)}
        onSaved={async (name) => {
          setKeyFor(null)
          await loadMcpServers()
          void offerReload(tr('connectors.alert.keySaved', { name }))
        }}
      />
    </SafeAreaView>
  )
}

// ── Server detail sheet ─────────────────────────────────────────────────────

function ServerSheet({
  server, runtime, desktopOnly, autoSignIn, onAutoSignInHandled, onClose, onChanged, onRemoved, onNeedKey,
}: {
  server: McpServer | null
  runtime?: McpRuntime
  /** Loopback pairing + command transport — can't run on the phone. */
  desktopOnly?: boolean
  /** Start OAuth sign-in as soon as this sheet opens (post-catalog-install). */
  autoSignIn?: boolean
  onAutoSignInHandled?: () => void
  onClose: () => void
  onChanged: () => void
  onRemoved: (name: string) => void
  onNeedKey: (name: string) => void
}) {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<McpTestResult | null>(null)
  const [removing, setRemoving] = useState(false)
  /** In-app OAuth sign-in: waiting on the browser, failed, or timed out. */
  const [oauthFlow, setOauthFlow] = useState<{
    phase: 'waiting' | 'error' | 'timeout'
    message?: string
    authUrl?: string
    tabId?: string
  } | null>(null)
  /**
   * Sign-in is running in the built-in Browser tab: the sheet's Modal hides
   * while it is up (a Modal floats above every tab, so the browser would be
   * unreachable behind it) and the poll keeps going here.
   */
  const [inBrowser, setInBrowser] = useState(false)
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const activeSession = useRef<string | null>(null)
  /**
   * The server the active session belongs to, ref'd alongside it: when the
   * sheet CLOSES, `server` is already null, so reading `server?.name` in the
   * cleanup effect skipped the gateway-side cancel — the flow (and its
   * callback worker) hung until the server's own timeout. The ref still
   * knows the name.
   */
  const activeName = useRef<string | null>(null)
  /** Bumped on every stop so a start RPC resolving after a cancel is ignored. */
  const flowGen = useRef(0)
  /** Stable bridge so the post-install auto-sign-in effect can call startSignIn. */
  const startSignInRef = useRef<(() => void) | null>(null)
  const autoStartedFor = useRef<string | null>(null)

  const stopOauthPolling = useCallback(() => {
    flowGen.current++
    // The flow is over (or being superseded): a loopback callback that
    // arrives later must not close a tab or yank the user back here.
    disarmTabWatch()
    if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null }
    activeSession.current = null
    activeName.current = null
  }, [])

  // Leaving the sheet (closing it OR switching servers) stops the poller and
  // cancels the gateway-side flow so its callback worker isn't left hanging.
  // Uses the ref'd name — `server` is null by the time a close lands here.
  useEffect(() => {
    const session = activeSession.current
    const name = activeName.current
    if (session && name) void cancelMcpOauth(name, session).catch(() => {})
    stopOauthPolling()
    setOauthFlow(null)
    setInBrowser(false)
    setResult(null)
    autoStartedFor.current = null
    return undefined
  }, [server?.name, stopOauthPolling])

  // Post-install OAuth: start sign-in once the sheet owns a server that still
  // needs a token. startSignInRef is assigned below, before effects flush.
  useEffect(() => {
    if (!server || !autoSignIn) return
    if (server.auth !== 'oauth' || server.oauth_tokens_present !== false) return
    if (autoStartedFor.current === server.name) return
    autoStartedFor.current = server.name
    onAutoSignInHandled?.()
    startSignInRef.current?.()
  }, [autoSignIn, server, onAutoSignInHandled])

  // Coming back to this screen — via the callback watcher's navigate, or by
  // hand after closing the browser tab early — restores the sheet with the
  // still-running poll's Cancel + system-browser fallback. The in-app tab is
  // still open, so the waiting row also offers "Back to sign-in tab".
  useFocusEffect(useCallback(() => { setInBrowser(false) }, []))

  useEffect(
    () => () => {
      const session = activeSession.current
      const name = activeName.current
      if (session && name) void cancelMcpOauth(name, session).catch(() => {})
      stopOauthPolling()
    },
    [stopOauthPolling],
  )

  if (!server) return null
  const st = statusOf(server, runtime)
  // Mockup detail status: "● Connected · N tools exposed".
  const statusText =
    (st.key === 'connectors.status.connected' || st.key === 'connectors.status.connectedTools') && (runtime?.tools ?? 0) > 0
      ? t('connectors.status.exposed', { n: runtime?.tools ?? 0 })
      : t(st.key, st.vars)

  const startSignIn = async () => {
    stopOauthPolling()
    // Cancel or a sheet close while start_flow is in flight bumps the gen;
    // its resolved session must then be cancelled, not armed into a flow.
    const gen = flowGen.current
    setOauthFlow({ phase: 'waiting' })
    let session: string
    let authUrl: string
    try {
      const started = await startMcpOauth(server.name)
      if (gen !== flowGen.current) {
        void cancelMcpOauth(server.name, started.session_id).catch(() => {})
        return
      }
      session = started.session_id
      authUrl = started.auth_url
    } catch (err) {
      if (gen !== flowGen.current) return
      setOauthFlow({ phase: 'error', message: err instanceof Error ? err.message : String(err) })
      return
    }
    activeSession.current = session
    activeName.current = server.name
    // Sign-in runs in the built-in Browser tab by default (real cookies, no
    // app switch). The sheet hides while the tab is up; when the provider
    // redirects to the gateway's loopback callback the one-shot watcher
    // closes that tab and returns here — the poll below completes the flow.
    setInBrowser(true)
    const tabId = openInAppBrowserTab(authUrl, {
      match: OAUTH_CALLBACK_RE,
      onMatch: () => {
        setOauthFlow((f) => (f ? { ...f, tabId: undefined } : f))
        setInBrowser(false)
        router.navigate('/(tabs)/connectors')
      },
    })
    setOauthFlow({ phase: 'waiting', authUrl, tabId: tabId ?? undefined })
    const startedAt = Date.now()
    pollTimer.current = setInterval(() => {
      if (activeSession.current !== session) { stopOauthPolling(); return }
      if (Date.now() - startedAt > 5 * 60_000) {
        const name = server.name
        stopOauthPolling()
        void cancelMcpOauth(name, session).catch(() => {})
        setOauthFlow({ phase: 'timeout' })
        setInBrowser(false) // the flow ended — the sheet owes the user a "Try again"
        return
      }
      void pollMcpOauth(server.name, session)
        .then((status) => {
          if (activeSession.current !== session) return
          if (status.status === 'approved') {
            stopOauthPolling()
            setOauthFlow(null)
            setInBrowser(false)
            void loadMcpServers()
            onChanged()
          } else if (status.status === 'error') {
            stopOauthPolling()
            setOauthFlow({ phase: 'error', message: status.error ?? status.error_message })
            setInBrowser(false)
          }
        })
        .catch(() => { /* transient RPC hiccup — keep polling */ })
    }, 1_500)
  }

  const cancelSignIn = () => {
    const session = activeSession.current
    const name = server.name
    stopOauthPolling()
    if (session) void cancelMcpOauth(name, session).catch(() => {})
    setOauthFlow(null)
    setInBrowser(false)
  }

  // Assigned every render so the effect above always calls the current flow
  // implementation (with this server's name and state setters).
  startSignInRef.current = () => { void startSignIn() }

  const runTest = async () => {
    setTesting(true)
    setResult(null)
    try {
      setResult(await testMcpServer(server.name))
    } catch (err) {
      setResult({ ok: false, error: err instanceof Error ? err.message : String(err), tools: [] })
    } finally {
      setTesting(false)
    }
  }

  const runRemove = async () => {
    const removeLabel = tr('common.remove')
    const btn = await showAlert(
      tr('connectors.remove.title', { name: server.name }),
      tr('connectors.remove.body'),
      [
        { text: tr('common.cancel'), style: 'cancel' },
        { text: removeLabel, style: 'destructive' },
      ],
    )
    if (btn.text !== removeLabel) return
    setRemoving(true)
    try {
      await removeMcpServer(server.name)
      onChanged()
      onRemoved(server.name)
    } catch (err) {
      void showAlert(tr('connectors.alert.removeFailed'), err instanceof Error ? err.message : String(err))
    } finally {
      setRemoving(false)
    }
  }

  const oauthMissing = server.auth === 'oauth' && server.oauth_tokens_present === false
  // The in-app OAuth tab is still open when the sheet is restored on focus.
  const resumeTabId = oauthFlow?.tabId
  let testLine = ''
  if (result?.ok) {
    testLine = t('connectors.detail.testOk', { n: result.tools.length })
    if (result.prompts) testLine += t('connectors.detail.testPrompts', { n: result.prompts })
    if (result.resources) testLine += t('connectors.detail.testResources', { n: result.resources })
  }

  return (
    <Modal visible={!inBrowser} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={s.sheetRoot} behavior="padding">
        <SheetBackdrop onPress={onClose} />
        <SheetCard style={s.sheetCard}>
          <SheetGrabber />
          <View style={[s.sheetHeadRow, { flexDirection: dir.row }]}>
            <View style={s.sheetHeadBody}>
              <SheetHeader
                title={server.name}
                sub={
                  <>
                    <Dot kind={st.dot} size={7} />
                    <Txt size={11.5} weight="600" color={st.color} numberOfLines={1}>{statusText}</Txt>
                  </>
                }
                link={{ label: t('connectors.detail.test'), icon: 'zap', onPress: () => void runTest(), accessibilityLabel: t('connectors.detail.testA11y') }}
              />
            </View>
            <HeaderButton onPress={onClose} accessibilityLabel={t('common.close')}>
              <Icon name="x" size={14} color={C.textDim} />
            </HeaderButton>
          </View>

          <ScrollView style={s.sheetScroll} contentContainerStyle={s.sheetScrollBody} keyboardShouldPersistTaps="handled">
            <View style={s.info}>
              <InfoRow icon="server">
                <View style={[s.infoText, { flexDirection: dir.row }]}>
                  <Txt size={11.5} color={C.text}>{t('connectors.detail.transport')}</Txt>
                  <View style={s.grow} />
                  <Txt size={11} mono color={C.accentText}>{server.transport}</Txt>
                </View>
              </InfoRow>
              <InfoRow icon="key">
                <View style={[s.infoText, { flexDirection: dir.row }]}>
                  <Txt size={11.5} color={C.text}>{t('connectors.detail.auth')}</Txt>
                  <View style={s.grow} />
                  <Txt size={11} mono color={C.accentText}>
                    {server.auth === 'oauth'
                      ? (server.oauth_tokens_present ? t('connectors.oauth.labelSignedIn') : t('connectors.oauth.label'))
                      : (server.auth ?? '—')}
                  </Txt>
                </View>
              </InfoRow>
              {server.url ? (
                <InfoRow icon="link">
                  <Txt size={11} mono ltr color={C.textDim} numberOfLines={2}>{server.url}</Txt>
                </InfoRow>
              ) : null}
              {server.command ? (
                <InfoRow icon="square-terminal">
                  <Txt size={11} mono ltr color={C.textDim} numberOfLines={3}>
                    {[server.command, ...(server.args ?? [])].join(' ')}
                  </Txt>
                </InfoRow>
              ) : null}
              {server.env && server.env.length > 0 ? (
                <InfoRow icon="key">
                  <Txt size={11} mono ltr color={C.textDim} numberOfLines={2}>
                    {t('connectors.detail.env', { keys: server.env.join(', ') })}
                  </Txt>
                </InfoRow>
              ) : null}
            </View>

            {desktopOnly ? (
              <Txt size={11.5} color={C.textFaint} style={s.hint}>{t('connectors.detail.desktopHint')}</Txt>
            ) : null}

            {oauthMissing ? (
              oauthFlow ? (
                oauthFlow.phase === 'waiting' ? (
                  <View style={s.oauthWaiting}>
                    <View style={[s.oauthRow, { flexDirection: dir.row }]}>
                      <Spinner size="small" color={C.textDim} />
                      <Txt size={11.5} color={C.textDim} style={s.oauthMsg}>{t('connectors.oauth.waiting')}</Txt>
                      <Pressable
                        onPress={cancelSignIn}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel={t('connectors.oauth.cancelA11y')}
                      >
                        <Txt size={12} weight="700" color={C.accent}>{t('common.cancel')}</Txt>
                      </Pressable>
                    </View>
                    {/* Some providers refuse app-internal browsers — the
                        system-browser path stays one tap away; the poll
                        completes the flow either way. */}
                    <Pressable
                      onPress={() => {
                        const url = oauthFlow.authUrl
                        if (url) void Linking.openURL(url).catch(() => {})
                      }}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={t('connectors.oauth.systemBrowserA11y')}
                    >
                      <Txt size={11.5} color={C.textDim}>{t('connectors.oauth.systemBrowser')}</Txt>
                    </Pressable>
                    {resumeTabId ? (
                      <Pressable
                        onPress={() => {
                          switchTab(resumeTabId)
                          setInBrowser(true)
                          router.navigate('/(tabs)/browser')
                        }}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel={t('connectors.oauth.resumeInBrowser')}
                      >
                        <Txt size={11.5} color={C.textDim}>{t('connectors.oauth.resumeInBrowser')}</Txt>
                      </Pressable>
                    ) : null}
                  </View>
                ) : (
                  <View style={[s.oauthRow, { flexDirection: dir.row }]}>
                    <Icon name={oauthFlow.phase === 'timeout' ? 'clock' : 'triangle-alert'} size={14} color={C.amber} />
                    <Txt size={11.5} color={C.amber} numberOfLines={3} style={s.oauthMsg}>
                      {oauthFlow.message
                        ? oauthFlow.message
                        : oauthFlow.phase === 'timeout'
                          ? t('connectors.oauth.timeout')
                          : t('connectors.oauth.failed')}
                    </Txt>
                    <Pressable
                      onPress={() => void startSignIn()}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={t('connectors.oauth.tryAgain')}
                    >
                      <Txt size={12} weight="700" color={C.accent}>{t('connectors.oauth.tryAgain')}</Txt>
                    </Pressable>
                  </View>
                )
              ) : (
                <View style={[s.oauthRow, { flexDirection: dir.row }]}>
                  <Txt size={11.5} color={C.textFaint} style={s.oauthMsg}>{t('connectors.oauth.hint')}</Txt>
                  <PrimaryBtn
                    onPress={() => void startSignIn()}
                    small
                    accessibilityLabel={t('connectors.oauth.signIn')}
                  >
                    <Txt size={11.5} weight="600" color={C.onAccent}>{t('connectors.oauth.signIn')}</Txt>
                  </PrimaryBtn>
                </View>
              )
            ) : null}

            {testing ? (
              <View style={[s.oauthRow, { flexDirection: dir.row }]}>
                <Spinner size="small" color={C.textDim} />
                <Txt size={11.5} color={C.textDim} style={s.oauthMsg}>{t('connectors.detail.testProgress')}</Txt>
              </View>
            ) : null}

            {result ? (
              <View style={s.testResult}>
                {result.ok ? (
                  <>
                    <View style={[s.statusLine, { flexDirection: dir.row }]}>
                      <IconTile name="circle-check" size="sm" />
                      <Txt size={11.5} color={C.greenSoft} style={s.grow}>{testLine}</Txt>
                    </View>
                    <View style={[s.toolChips, { flexDirection: dir.row }]}>
                      {result.tools.slice(0, 20).map((tool) => (
                        <DataChip key={tool.name}>{tool.name}</DataChip>
                      ))}
                      {result.tools.length > 20 ? (
                        <DataChip>{t('connectors.detail.moreTools', { n: result.tools.length - 20 })}</DataChip>
                      ) : null}
                    </View>
                  </>
                ) : (
                  <Txt size={11.5} color={C.red}>
                    {t('connectors.detail.testFailed', { why: result.error ?? '' })}
                  </Txt>
                )}
              </View>
            ) : null}
          </ScrollView>

          <View style={[s.sheetActions, { flexDirection: dir.row }]}>
            <GhostBtn
              onPress={() => onNeedKey(server.name)}
              small
              style={s.actionGhost}
              accessibilityLabel={t('connectors.detail.apiKeyA11y')}
            >
              <Icon name="key" size={14} color={C.text} />
              <Txt size={11.5} weight="600" color={C.text} numberOfLines={1}>{t('connectors.apiKeyTag')}</Txt>
            </GhostBtn>
            <GhostBtn
              onPress={() => void runRemove()}
              disabled={removing}
              small
              style={s.actionGhost}
              accessibilityLabel={t('connectors.detail.removeA11y')}
            >
              <Icon name="trash-2" size={14} color={C.red} />
              <Txt size={11.5} weight="600" color={C.red} numberOfLines={1}>
                {removing ? t('connectors.detail.removing') : t('common.remove')}
              </Txt>
            </GhostBtn>
          </View>
        </SheetCard>
      </KeyboardAvoidingView>
    </Modal>
  )
}

// ── Add-custom sheet ────────────────────────────────────────────────────────

function AddSheet({
  open, onClose, onAdded,
}: {
  open: boolean
  onClose: () => void
  onAdded: (name: string) => void | Promise<void>
}) {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const [kind, setKind] = useState<'url' | 'command'>('url')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [command, setCommand] = useState('')
  const [bearer, setBearer] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<FormError | null>(null)

  useEffect(() => {
    if (open) setErr(null)
  }, [open])

  const submit = async () => {
    const trimmed = name.trim().toLowerCase().replace(/\s+/g, '-')
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(trimmed)) {
      setErr({ key: 'connectors.add.errName' })
      return
    }
    if (kind === 'url' && !/^https?:\/\//i.test(url.trim())) {
      setErr({ key: 'connectors.add.errUrl' })
      return
    }
    if (kind === 'command' && !command.trim()) {
      setErr({ key: 'connectors.add.errCommand' })
      return
    }
    setSaving(true)
    setErr(null)
    try {
      // The first token is the executable; the rest become its args.
      const parts = command.trim().split(/\s+/).filter(Boolean)
      await addCustomServer({
        name: trimmed,
        url: kind === 'url' ? url.trim() : undefined,
        command: kind === 'command' ? parts[0] : undefined,
        args: kind === 'command' && parts.length > 1 ? parts.slice(1) : undefined,
        bearerToken: bearer.trim() || undefined,
      })
      setName(''); setUrl(''); setCommand(''); setBearer('')
      await onAdded(trimmed)
    } catch (e) {
      setErr({ text: e instanceof Error ? e.message : String(e) })
    } finally {
      setSaving(false)
    }
  }

  if (!open) return null

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={s.sheetRoot} behavior="padding">
        <SheetBackdrop onPress={onClose} />
        <SheetCard style={s.sheetCard}>
          <SheetGrabber />
          <View style={[s.sheetHeadRow, { flexDirection: dir.row }]}>
            <View style={s.sheetHeadBody}>
              <SheetHeader title={t('connectors.add.title')} />
            </View>
            <HeaderButton onPress={onClose} accessibilityLabel={t('common.close')}>
              <Icon name="x" size={14} color={C.textDim} />
            </HeaderButton>
          </View>

          <Segmented
            options={[
              { key: 'url', label: t('connectors.add.kindUrl') },
              { key: 'command', label: t('connectors.add.kindCommand') },
            ]}
            value={kind}
            onChange={setKind}
          />

          <ScrollView contentContainerStyle={s.formBody} keyboardShouldPersistTaps="handled">
            <Txt size={11.5} color={C.textFaint} style={s.hint}>{t('connectors.add.syncHint')}</Txt>
            <Field
              value={name}
              onChangeText={setName}
              placeholder={t('connectors.add.namePlaceholder')}
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel={t('connectors.field.nameA11y')}
            />
            {kind === 'url' ? (
              <Field
                value={url}
                onChangeText={setUrl}
                placeholder={t('connectors.add.urlPlaceholder')}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                accessibilityLabel={t('connectors.field.urlA11y')}
              />
            ) : (
              <Field
                value={command}
                onChangeText={setCommand}
                placeholder={t('connectors.add.commandPlaceholder')}
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel={t('connectors.field.commandA11y')}
              />
            )}
            <Field
              value={bearer}
              onChangeText={setBearer}
              placeholder={t('connectors.add.bearerPlaceholder')}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              accessibilityLabel={t('connectors.field.bearerA11y')}
            />
            {kind === 'command' ? (
              <Txt size={11.5} color={C.textFaint} style={s.hint}>{t('connectors.add.commandHint')}</Txt>
            ) : null}
            {err ? <Txt size={12} color={C.red} style={s.hint}>{errText(err, t)}</Txt> : null}
          </ScrollView>

          <View style={[s.sheetActions, { flexDirection: dir.row }]}>
            <GhostBtn
              label={t('common.cancel')}
              onPress={onClose}
              disabled={saving}
              style={s.formBtn}
            />
            <PrimaryBtn
              onPress={() => void submit()}
              disabled={saving}
              style={s.formBtn}
              accessibilityLabel={t('connectors.addA11y')}
            >
              <Txt size={12.5} weight="600" color={C.onAccent}>
                {saving ? t('connectors.add.adding') : t('common.add')}
              </Txt>
            </PrimaryBtn>
          </View>
        </SheetCard>
      </KeyboardAvoidingView>
    </Modal>
  )
}

// ── API-key sheet ───────────────────────────────────────────────────────────

function KeySheet({
  name, onClose, onSaved,
}: {
  name: string | null
  onClose: () => void
  onSaved: (name: string) => void | Promise<void>
}) {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<FormError | null>(null)

  useEffect(() => { if (name) { setValue(''); setErr(null) } }, [name])

  if (!name) return null

  // `${MCP_<NAME>_API_KEY}` — the .env KEY reference, not a secret value.
  const envRef = `\${MCP_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY}`

  const submit = async () => {
    if (!value.trim()) {
      setErr({ key: 'connectors.key.errEmpty' })
      return
    }
    setSaving(true)
    setErr(null)
    try {
      await saveMcpApiKey(name, value.trim())
      await onSaved(name)
    } catch (e) {
      setErr({ text: e instanceof Error ? e.message : String(e) })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={s.sheetRoot} behavior="padding">
        <SheetBackdrop onPress={onClose} />
        <SheetCard style={s.sheetCard}>
          <SheetGrabber />
          <View style={[s.sheetHeadRow, { flexDirection: dir.row }]}>
            <View style={s.sheetHeadBody}>
              <SheetHeader title={t('connectors.key.title', { name })} />
            </View>
            <HeaderButton onPress={onClose} accessibilityLabel={t('common.close')}>
              <Icon name="x" size={14} color={C.textDim} />
            </HeaderButton>
          </View>
          <Txt size={11.5} color={C.textFaint} style={s.hint}>
            {t('connectors.key.hintPre')}
            <Txt size={11.5} mono ltr color={C.textFaint}>{envRef}</Txt>
            {t('connectors.key.hintPost')}
          </Txt>
          <Field
            value={value}
            onChangeText={setValue}
            placeholder={t('connectors.key.placeholder')}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            accessibilityLabel={t('connectors.key.fieldA11y')}
          />
          {err ? <Txt size={12} color={C.red} style={s.hint}>{errText(err, t)}</Txt> : null}
          <View style={[s.sheetActions, { flexDirection: dir.row }]}>
            <GhostBtn
              label={t('common.cancel')}
              onPress={onClose}
              disabled={saving}
              style={s.formBtn}
            />
            <PrimaryBtn
              onPress={() => void submit()}
              disabled={saving}
              style={s.formBtn}
              accessibilityLabel={t('common.save')}
            >
              <Txt size={12.5} weight="600" color={C.onAccent}>
                {saving ? t('connectors.key.saving') : t('common.save')}
              </Txt>
            </PrimaryBtn>
          </View>
        </SheetCard>
      </KeyboardAvoidingView>
    </Modal>
  )
}

// ── Styles ──────────────────────────────────────────────────────────────────

const makeS = () => StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  kbListWrap: { flex: 1 },
  grow: { flex: 1, minWidth: 0 },

  // Search + "+ Add"
  searchRow: { alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingTop: 10, marginBottom: 8 },
  searchWrap: { flex: 1 },
  addBtn: { paddingHorizontal: 12, height: 36, flexShrink: 0 },

  // Yours (n) | Browse
  segmented: { marginHorizontal: 12, marginBottom: 8 },

  // Lists
  listContent: { paddingHorizontal: 12, paddingBottom: 18 },
  browseContent: { paddingHorizontal: 12, paddingBottom: 18 },

  // Keyless Research Mode + Starter Packs
  researchCard: {
    padding: 12,
    gap: 8,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: C.border,
  },
  researchCardActive: {
    borderColor: C.accentLine,
  },
  researchHead: { alignItems: 'center', gap: 8 },
  researchBody: { lineHeight: 16.5 },
  researchFoot: { alignItems: 'center', gap: 8, marginTop: 2 },
  packsBlock: { gap: 8, marginBottom: 10 },
  packStrip: { gap: 8, paddingBottom: 2 },
  packCard: {
    width: 212,
    padding: 11,
    gap: 4,
    borderWidth: 1,
    borderColor: C.border,
  },
  packCardDone: {
    borderColor: C.borderStrong,
  },
  packTopRow: { alignItems: 'center', marginBottom: 4 },
  packCheckCircle: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  packFoot: { marginTop: 6, minHeight: 28, justifyContent: 'center' },
  packBtn: { alignSelf: 'stretch' },
  packBusyRow: { alignItems: 'center', gap: 6 },
  packDoneRow: { alignItems: 'center', gap: 5 },
  iconStack: { alignItems: 'center', flexShrink: 0 },
  iconStackItem: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
    borderColor: C.bgCard,
    backgroundColor: C.bgWell,
    overflow: 'hidden',
  },

  nestedTitle: { alignItems: 'center', gap: 6, minWidth: 0 },
  nestedName: { flexShrink: 1 },

  // Empty / centered states
  emptyText: { marginTop: 48 },
  emptyState: { alignItems: 'center', marginTop: 40, gap: 10, paddingHorizontal: 24 },
  unsupported: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 8 },
  unsupportedTitle: { marginTop: 8 },
  unsupportedBody: { marginTop: 2 },

  // Error banner
  errBanner: { alignItems: 'center', gap: 8, marginHorizontal: 12, marginBottom: 8, padding: 10 },
  errBannerText: { flex: 1 },

  // Sheets
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  sheetCard: { gap: 10 },
  sheetHeadRow: { alignItems: 'flex-start', gap: 8 },
  sheetHeadBody: { flex: 1, minWidth: 0 },
  sheetScroll: { maxHeight: 340, flexGrow: 0 },
  sheetScrollBody: { gap: 8 },
  info: {
    marginTop: 8,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 10,
    backgroundColor: C.bgWell,
    overflow: 'hidden',
  },
  infoText: { alignItems: 'center', gap: 10, flex: 1 },
  hint: { lineHeight: 17 },
  oauthRow: { alignItems: 'center', gap: 8 },
  oauthWaiting: { gap: 4 },
  oauthMsg: { flex: 1 },
  testResult: { gap: 8, paddingTop: 2 },
  statusLine: { alignItems: 'center', gap: 8 },
  toolChips: { flexWrap: 'wrap', gap: 6 },
  sheetActions: { gap: 8, marginTop: 6 },
  actionGhost: { flex: 1, minHeight: 36, paddingVertical: 6, paddingHorizontal: 10 },
  formBody: { gap: 8 },
  formBtn: { flex: 1, minHeight: 40 },
})
