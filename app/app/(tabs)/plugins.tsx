import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import { View, FlatList, StyleSheet, Pressable } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller'
import Animated, { useAnimatedStyle } from 'react-native-reanimated'
import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { ScreenShell } from '../../src/components/ScreenShell'
import { MochiMark } from '../../src/components/MochiMark'
import { Icon } from '../../src/components/Icon'
import { Card, Dot, Elev, Field, Pill, Segmented, Spinner, Toggle, Txt, type DotKind } from '../../src/components/ui'
import { C, useStyles } from '../../src/lib/theme'
import { useDir, useT } from '../../src/lib/strings'
import { isConnected as isConnectedAtom } from '../../src/lib/gateway'
import {
  plugins, pluginCounts, pluginWarnings, pluginMissingEnv, pluginError, pluginsLoading,
  pluginsUnsupported, pluginToggling, loadPlugins, togglePlugin,
  type AgentPlugin,
} from '../../src/lib/pluginsState'

/**
 * Plugins — the agent's installed plugins (bundled + user) over the gateway's
 * `plugins.manage` RPC, the same surface as the TUI's Plugins Hub. List with a
 * source filter, per-row on/off toggle, status + version. Deliberately no
 * install/update here: those actions live on the same RPC for a later slice,
 * and the data layer (pluginsState.ts) already speaks the full contract.
 *
 * A toggle writes the machine's config only — it lands on the next session,
 * which the hint under the filter says in plain words.
 */

type StatusInfo = { key: string; color: string; dot: DotKind }

/** A failed toggle's message, kept OUT of the shared `pluginError` so the load
 * banner's "Couldn't load plugins —" prefix never wraps it: the toggle speaks
 * alone, through its own banner line. */
const toggleError = atom<string | null>(null)

/** Truthful status line — 'not enabled' is the default-off state, not a fault. */
function statusOf(plugin: AgentPlugin): StatusInfo {
  if (plugin.status === 'enabled') return { key: 'plugins.status.enabled', color: C.greenSoft, dot: 'green' }
  if (plugin.status === 'disabled') return { key: 'plugins.status.disabled', color: C.textFaint, dot: 'idle' }
  return { key: 'plugins.status.notEnabled', color: C.textFaint, dot: 'idle' }
}

export default function Plugins() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  // BUG-133: chat-pad pattern on the LIST only — the filter field stays
  // top-anchored while the results viewport ends at the keyboard's top edge.
  const kb = useReanimatedKeyboardAnimation()
  const kbPad = useAnimatedStyle(() => ({ paddingBottom: -kb.height.value }))
  const online = useStore(isConnectedAtom)
  const rows = useStore(plugins)
  const counts = useStore(pluginCounts)
  const warnings = useStore(pluginWarnings)
  const missingEnv = useStore(pluginMissingEnv)
  const loading = useStore(pluginsLoading)
  const listError = useStore(pluginError)
  const toggleFail = useStore(toggleError)
  const unsupported = useStore(pluginsUnsupported)
  const busyKey = useStore(pluginToggling)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<'all' | 'bundled' | 'user'>('all')

  // BUG-118: pluginsState has no fetch dedup, so collapse concurrent refresh()
  // callers (mount effect, focus effect, pull-to-refresh, error Retry) into
  // one in-flight pass instead of stacking duplicate list fetches.
  const refreshingRef = useRef(false)
  const refresh = useCallback(() => {
    if (!online || refreshingRef.current) return
    refreshingRef.current = true
    void (async () => {
      try {
        await loadPlugins()
      } finally {
        refreshingRef.current = false
      }
    })()
  }, [online])

  // Refresh on mount and whenever the gateway (re)connects — `online`
  // flips true on reconnect, so the effect below re-runs `refresh`.
  useEffect(() => { refresh() }, [refresh])

  // BUG-118: tabs stay mounted (BUG-055), so the mount effect above never
  // re-runs after the first visit — refetch on every focus too, or the
  // screen shows stale toggles on return. The in-flight guard in `refresh`
  // collapses the double call on the first focus. No poll: rows change only
  // through this screen (or the machine's CLI between visits).
  useFocusEffect(
    useCallback(() => {
      if (!online) return
      refresh()
      return undefined
    }, [online, refresh]),
  )

  /** A toggle landed — patch the row in place from the RPC's refreshed row. */
  const toggle = useCallback(async (plugin: AgentPlugin, enable: boolean) => {
    toggleError.set(null)
    try {
      const patched = await togglePlugin(plugin.key, enable)
      plugins.set(
        plugins.get().map((r) =>
          r.key === plugin.key
            ? patched ?? { ...r, status: enable ? 'enabled' : 'disabled' }
            : r),
      )
    } catch (err) {
      toggleError.set(t('plugins.error.toggle', {
        name: plugin.name,
        why: err instanceof Error ? err.message : String(err),
      }))
    }
  }, [t])

  const list = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows
      .filter((p) => tab === 'all' || (tab === 'bundled' ? p.source === 'bundled' : p.source !== 'bundled'))
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q) || p.description.toLowerCase().includes(q))
  }, [rows, tab, query])

  /** Source token as the row's accent pill ("bundled" / "user" / …). */
  const sourceLabel = useCallback((raw: string): string => {
    const token = raw.trim().toLowerCase()
    if (token === 'bundled') return t('plugins.source.bundled')
    if (token === 'user') return t('plugins.source.user')
    return token
  }, [t])

  if (unsupported) {
    return (
      <SafeAreaView style={s.safe} edges={['bottom']}>
        <ScreenShell title={t('plugins.title')} showBrand>
          <View style={s.unsupported}>
            <MochiMark size={64} mood="sleepy" />
            <Txt size={16} weight="700" center style={s.unsupportedTitle}>
              {t('plugins.unsupported.title')}
            </Txt>
            <Txt size={13.5} color={C.textDim} center style={s.unsupportedBody}>
              {t('plugins.unsupported.body')}
            </Txt>
          </View>
        </ScreenShell>
      </SafeAreaView>
    )
  }

  const emptyText = !online
    ? t('common.offline')
    : query.trim()
      ? t('plugins.empty.matches')
      : t('plugins.empty.none')

  const tabOptions = [
    { key: 'all' as const, label: t('plugins.tab.all', { n: rows.length }) },
    { key: 'bundled' as const, label: t('plugins.tab.bundled', { n: counts.bundled }) },
    { key: 'user' as const, label: t('plugins.tab.user', { n: counts.user }) },
  ]

  return (
    <SafeAreaView style={s.safe} edges={['bottom']}>
      <ScreenShell title={t('plugins.title')} showBrand>
        {/* app-scroll's padded top block: filter + All/Bundled/User switch +
            the "applies to new sessions" hint. Kept OUTSIDE the keyboard-
            padded list wrap so the field stays put (BUG-133). */}
        <View style={s.top}>
          <Field
            value={query}
            onChangeText={setQuery}
            placeholder={t('plugins.filter.placeholder')}
            autoCorrect={false}
            accessibilityLabel={t('plugins.filter.a11y')}
            wrapStyle={s.filter}
          />
          <Segmented options={tabOptions} value={tab} onChange={setTab} style={s.segment} />
          <Txt size={11} color={C.textFaint} style={s.hint}>{t('plugins.hint.newSessions')}</Txt>
        </View>

        {warnings.length > 0 ? (
          <Elev style={[s.noteBanner, { flexDirection: dir.row }]}>
            <Icon name="alert-circle" size={14} color={C.amber} />
            <View style={s.noteBody}>
              <Txt size={11} weight="700" color={C.amber}>{t('plugins.warnings')}</Txt>
              {warnings.map((w, i) => (
                <Txt key={`${i}:${w}`} size={11.5} color={C.textDim}>{w}</Txt>
              ))}
            </View>
          </Elev>
        ) : null}

        {missingEnv.length > 0 ? (
          <Elev style={[s.noteBanner, { flexDirection: dir.row }]}>
            <Icon name="alert-circle" size={14} color={C.amber} />
            <Txt size={11.5} color={C.textDim} style={s.noteText}>
              {t('plugins.missingEnv', { keys: missingEnv.join(', ') })}
            </Txt>
          </Elev>
        ) : null}

        {listError ? (
          <Elev style={[s.errBanner, { flexDirection: dir.row }]}>
            <Icon name="alert-circle" size={14} color={C.amber} />
            <Txt size={12.5} color={C.textDim} numberOfLines={2} style={s.errBannerText}>
              {t('plugins.error.load', { why: listError })}
            </Txt>
            <Pressable
              onPress={refresh}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('plugins.error.retryA11y')}
            >
              <Txt size={13} weight="800" color={C.accent}>{t('common.retry')}</Txt>
            </Pressable>
          </Elev>
        ) : null}

        {toggleFail ? (
          <Elev style={[s.errBanner, { flexDirection: dir.row }]}>
            <Icon name="alert-circle" size={14} color={C.amber} />
            <Txt size={12.5} color={C.textDim} numberOfLines={2} style={s.errBannerText}>
              {toggleFail}
            </Txt>
            <Pressable
              onPress={() => toggleError.set(null)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
            >
              <Txt size={13} weight="800" color={C.accent}>{t('common.close')}</Txt>
            </Pressable>
          </Elev>
        ) : null}

        <Animated.View style={[s.kbListWrap, kbPad]}>
          <FlatList
            data={list}
            keyExtractor={(x) => x.key}
            keyboardShouldPersistTaps="handled"
            refreshing={loading && online}
            onRefresh={refresh}
            contentContainerStyle={s.listContent}
            ListEmptyComponent={
              loading || listError
                ? null
                : <Txt size={14} color={C.textFaint} center style={s.emptyText}>{emptyText}</Txt>
            }
            renderItem={({ item }) => {
              const st = statusOf(item)
              return (
                <Card style={s.pluginCard}>
                  <View style={[s.rowInner, { flexDirection: dir.row }]}>
                    <View style={s.rowBody}>
                      <View style={[s.nameRow, { flexDirection: dir.row }]}>
                        <Txt size={13} weight="700" numberOfLines={1} style={s.name}>
                          {item.name}
                        </Txt>
                        {item.version ? (
                          <Txt size={10} mono ltr color={C.textFaint} numberOfLines={1}>
                            {`v${item.version}`}
                          </Txt>
                        ) : null}
                        <Pill kind="accent" style={s.sourcePill} textStyle={s.sourcePillText}>
                          {sourceLabel(item.source)}
                        </Pill>
                      </View>
                      <View style={[s.statusRow, { flexDirection: dir.row }]}>
                        <Dot kind={st.dot} size={6} />
                        <Txt size={11} weight="600" color={st.color}>{t(st.key)}</Txt>
                      </View>
                      {item.description ? (
                        <Txt size={11.5} color={C.textDim} numberOfLines={2} style={s.rowDesc}>
                          {item.description}
                        </Txt>
                      ) : null}
                    </View>
                    {busyKey === item.key ? (
                      <View style={s.toggleWrap}>
                        <Spinner size="small" color={C.accent} />
                      </View>
                    ) : (
                      <Toggle
                        value={item.status === 'enabled'}
                        onChange={(v) => void toggle(item, v)}
                        accessibilityLabel={t('plugins.toggle.a11y', { name: item.name })}
                        style={s.toggleWrap}
                      />
                    )}
                  </View>
                </Card>
              )
            }}
          />
        </Animated.View>
      </ScreenShell>
    </SafeAreaView>
  )
}

const makeS = () => StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  kbListWrap: { flex: 1 },
  top: { paddingHorizontal: 14, paddingTop: 10 },
  filter: { marginBottom: 8 },
  segment: { marginBottom: 8 },
  hint: { marginBottom: 10, lineHeight: 16 },

  // Warnings / missing-env notes + the error banner (connectors' banner).
  noteBanner: { alignItems: 'flex-start', gap: 8, marginHorizontal: 14, marginBottom: 8, padding: 10 },
  noteBody: { flex: 1, gap: 2 },
  noteText: { flex: 1 },
  errBanner: { alignItems: 'center', gap: 8, marginHorizontal: 14, marginBottom: 8, padding: 10 },
  errBannerText: { flex: 1 },

  // app-scroll padding: 10 top / 14 horizontal / 18 bottom.
  listContent: { paddingHorizontal: 14, paddingBottom: 18 },
  pluginCard: { padding: 12 },
  rowInner: { alignItems: 'center', gap: 10 },
  rowBody: { flex: 1, minWidth: 0 },
  nameRow: { alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  name: { flexShrink: 1 },
  sourcePill: { paddingVertical: 1, paddingHorizontal: 5 },
  sourcePillText: { fontSize: 9.5 },
  statusRow: { alignItems: 'center', gap: 4, marginTop: 2 },
  rowDesc: { marginTop: 2, lineHeight: 17 },
  toggleWrap: { flexShrink: 0 },
  emptyText: { marginTop: 48 },

  // Unsupported (pre-Plugins-Hub gateway) — connectors' upgrade state.
  unsupported: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 8 },
  unsupportedTitle: { marginTop: 8 },
  unsupportedBody: { marginTop: 2 },
})
