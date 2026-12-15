import React, { useCallback, useEffect, useRef, useState } from 'react'
import { View, StyleSheet, ScrollView, AppState } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router } from 'expo-router'
import { useStore } from '@nanostores/react'
import * as Clipboard from 'expo-clipboard'
import { GhostBtn, Hero, PrimaryBtn, Txt } from '../src/components/ui'
import { C, useStyles } from '../src/lib/theme'
import { useDir, useT } from '../src/lib/strings'
import { connectThisPhone, loadSavedConfig, type ConnConfig } from '../src/lib/gateway'
import { linuxStatus } from '../src/lib/mochiRuntime'
import { loadThinker, thinkerAtom } from '../src/lib/thinker'
import { logText } from '../src/lib/log'
import { loadOnboarded, onboardedAtom } from '../src/lib/aboutMe'

/**
 * Entry screen (showcase #entry) — local only (2026-11-15).
 *
 * Boots the embedded runtime and then either resumes chat (returning user) or
 * starts the four-step onboarding: environment → thinker → providers → about
 * you.
 *
 * No remote pairing: a saved config from the remote era may still be on disk,
 * but it is never dialed. A one-time notice names it so it can be forgotten.
 */
export default function Onboarding() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const [phase, setPhase] = useState<'starting' | 'error'>('starting')
  const [detail, setDetail] = useState('')
  const [copiedDiag, setCopiedDiag] = useState(false)
  const [legacy, setLegacy] = useState<ConnConfig | null>(null)
  const mounted = useRef(true)
  // Populated before the root layout's first commit (it awaits loadOnboarded
  // alongside the fonts), so this is already final on the very first render.
  const onboarded = useStore(onboardedAtom)

  useEffect(() => {
    mounted.current = true
    void loadSavedConfig()
      .then((c) => {
        if (mounted.current && c && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(c.host)) setLegacy(c)
      })
      .catch(() => {})
    void loadOnboarded()
    return () => { mounted.current = false }
  }, [])

  const openAgent = useCallback(async () => {
    setPhase('starting')
    setDetail('')
    try {
      // Wait only for the native Rust bridge to respond — on first launch the
      // Linux guest (where Hermes/OpenCode run) is not installed yet until the
      // user goes through /onboarding/environment, so waiting on connectThisPhone()
      // here would hang forever on a fresh install.
      const st = await linuxStatus()
      if (!mounted.current) return
      await loadThinker()
      if (st?.bootstrapped && thinkerAtom.get() !== 'opencode') {
        void connectThisPhone().catch(() => {})
      }
      if (onboardedAtom.get()) router.replace('/(tabs)/projects')
      else router.replace('/onboarding/environment')
    } catch (e) {
      if (!mounted.current) return
      setDetail(e instanceof Error ? e.message : String(e))
      setPhase('error')
    }
  }, [])

  // Returning users never wait on this screen: the chat renders from local
  // caches while the embedded runtime boots behind it (the native side
  // starts CPython at process creation). The ONLY thing this path waits for
  // is the persisted onboarded flag — not the agent. First-run users keep
  // the waiting surface — their next step is the environment wizard, which
  // needs the runtime anyway.
  useEffect(() => {
    let alive = true
    void loadOnboarded().then(async () => {
      if (!alive) return
      if (onboardedAtom.get()) {
        await loadThinker()
        if (!alive) return
        router.replace('/(tabs)/projects')
        if (thinkerAtom.get() !== 'opencode') {
          void connectThisPhone().catch(() => {})
        }
      } else {
        void openAgent()
      }
    })
    return () => { alive = false }
  }, [openAgent])

  // If the first-run boot timed out while backgrounded, re-probe immediately
  // when the user returns to the app.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active' && phase === 'error') {
        void openAgent()
      }
    })
    return () => sub.remove()
  }, [phase, openAgent])

  // Returning users are redirected by the effect above. Render nothing until
  // then, so the first-run "starting" copy never flashes before Projects.
  if (onboarded) return <View style={{ flex: 1, backgroundColor: C.bg }} />

  const retry = () => {
    void openAgent()
  }

  const legacyName = legacy ? legacy.name || legacy.host : ''

  // A legacy config can surface before the boot already failed — the notice is
  // not tied to the error phase.
  const legacyNotice = legacy ? (
    <View style={s.legacy}>
      <Txt size={11.5} weight="700" color={C.amber} center style={s.legacyTitle}>
        {t('setup.entry.legacy.title')}
      </Txt>
      <Txt size={11} color={C.textDim} center>
        {t('setup.entry.legacy.body', { name: legacyName })}
      </Txt>
    </View>
  ) : null

  return (
    <SafeAreaView style={s.safe} edges={['top', 'bottom']}>
      <ScrollView
        style={s.scroll}
        contentContainerStyle={s.body}
        showsVerticalScrollIndicator={false}
      >
        <Hero title="Moch" sub={[t('setup.entry.kicker')]} />

        {phase === 'starting' ? (
          <View style={s.status}>
            <Txt size={12.5} color={C.textDim} center>
              {t('setup.entry.starting')}
            </Txt>
            <View style={[s.progress, { flexDirection: dir.row }]}>
              <View style={s.progressFill} />
            </View>
            <Txt size={11.5} color={C.textFaint} center style={s.hint}>
              {t('setup.entry.hint')}
            </Txt>
          </View>
        ) : (
          <View style={s.actions}>
            <Txt size={14} weight="600" center>
              {t('setup.entry.gatewayFailed')}
            </Txt>
            {detail ? (
              <Txt size={11.5} color={C.textFaint} center numberOfLines={4} style={s.detail}>
                {detail}
              </Txt>
            ) : null}
            {legacyNotice}
            <PrimaryBtn
              onPress={() => void retry()}
              label={t('setup.entry.tryAgain')}
              style={s.primary}
            />
            <GhostBtn
              onPress={() => router.replace('/(tabs)/projects')}
              label={t('setup.entry.openAnyway')}
              style={s.ghost}
            />
            <GhostBtn
              onPress={() => {
                const body = [detail ? `Error: ${detail}` : '', logText().slice(-4000)].filter(Boolean).join('\n\n')
                void Clipboard.setStringAsync(body || 'No diagnostic logs captured.').then(() => {
                  if (!mounted.current) return
                  setCopiedDiag(true)
                  setTimeout(() => { if (mounted.current) setCopiedDiag(false) }, 3000)
                })
              }}
              label={copiedDiag ? t('common.copied') : t('settings.about.copyDiagnostics')}
              style={s.diagBtn}
            />
          </View>
        )}

        {phase === 'starting' && legacy ? (
          <View style={s.legacyStandalone}>{legacyNotice}</View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  )
}

const makeS = () => StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  scroll: { flex: 1 },
  body: {
    flexGrow: 1,
    padding: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  status: {
    alignItems: 'center',
    marginTop: 18,
  },
  progress: {
    width: 120,
    height: 3,
    borderRadius: 999,
    overflow: 'hidden',
    backgroundColor: C.borderStrong,
    marginTop: 14,
  },
  progressFill: { width: '62%', height: '100%', borderRadius: 999, backgroundColor: C.accent },
  hint: { marginTop: 12, maxWidth: 240 },
  actions: {
    width: '100%',
    alignItems: 'stretch',
    gap: 8,
    marginTop: 18,
  },
  detail: { marginTop: 6 },
  legacy: {
    width: '100%',
    backgroundColor: C.amberSoft,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 12,
    padding: 10,
    marginTop: 4,
  },
  legacyStandalone: { width: '100%', marginTop: 18 },
  legacyTitle: { marginBottom: 3 },
  primary: { width: '100%' },
  ghost: { width: '100%' },
  diagBtn: { width: '100%' },
})
