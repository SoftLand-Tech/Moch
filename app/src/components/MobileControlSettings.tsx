import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { router } from 'expo-router'
import * as DocumentPicker from 'expo-document-picker'
import { useStore } from '@nanostores/react'
import {
  Card,
  Field,
  GhostBtn,
  HeaderButton,
  Kicker,
  Pill,
  PrimaryBtn,
  SectionLabel,
  Segmented,
  Spinner,
  SubBar,
  Toggle,
  Txt,
} from './ui'
import { Icon } from './Icon'
import { showAlert } from './AlertDialog'
import { C, useStyles } from '../lib/theme'
import { useDir, useT } from '../lib/strings'
import {
  armMobileEvents,
  clearMobileStop,
  mobileVoiceAtom,
  getLocalModelStatus,
  getMobileControlStatus,
  importLocalModel,
  listMobileApps,
  maybeNative,
  openMobileAccessibilitySettings,
  openMobileAppDetailsSettings,
  openMobileDisplayOverOtherAppsSettings,
  isMobileDisplayOverOtherApps,
  setMobileControlEnabled,
  setMobileOverlayEnabled,
  setMobilePolicyMode,
  setMobilePolicyPackages,
  setMobileTraceEnabled,
  startLocalModel,
  stopLocalModel,
  type LocalModelStatus,
  type MobileApp,
  type MobileControlStatus,
  type PolicyMode,
} from '../lib/mobileControl'
import { mobileTaskAtom, runMobileGoal, stopMobileGoal } from '../lib/mobileAgent'
import {
  clearGroqKey,
  getCloudFallbackEnabled,
  getGroqKey,
  setCloudFallbackEnabled,
  setGroqKey,
} from '../lib/mobileGroq'

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function mb(bytes: number): string {
  return (Math.max(0, bytes) / 1048576).toFixed(1)
}

function ToggleRow({
  title,
  subtitle,
  value,
  onChange,
  disabled,
}: {
  title: string
  subtitle?: string
  value: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={[s.toggleRow, { flexDirection: dir.row }, disabled && s.dim]}>
      <View style={s.flex}>
        <Txt size={13} weight="600" color={C.text}>{title}</Txt>
        {subtitle ? (
          <Txt size={11} color={C.textFaint} style={s.subText}>{subtitle}</Txt>
        ) : null}
      </View>
      <Toggle value={value} onChange={(v) => { if (!disabled) onChange(v) }} accessibilityLabel={title} />
    </View>
  )
}

export function MobileControlSettings() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const task = useStore(mobileTaskAtom)
  const voice = useStore(mobileVoiceAtom)

  const [status, setStatus] = useState<MobileControlStatus | null>(null)
  const [model, setModel] = useState<LocalModelStatus | null>(null)
  const [apps, setApps] = useState<MobileApp[]>([])
  const [loadingApps, setLoadingApps] = useState(false)
  const [showRestricted, setShowRestricted] = useState(false)
  const [goal, setGoal] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [keyPresent, setKeyPresent] = useState(false)
  const [fallback, setFallback] = useState(false)
  const [keyDraft, setKeyDraft] = useState('')
  const alive = useRef(true)

  const refresh = useCallback(async () => {
    if (!maybeNative()) {
      if (alive.current) setErr(t('mobile.noNative'))
      return
    }
    try {
      const st = await getMobileControlStatus()
      if (alive.current) {
        setStatus(st)
        setErr(st.lastError ? st.lastError : null)
      }
      try {
        const m = await getLocalModelStatus()
        if (alive.current) setModel(m)
      } catch {
        // keep the previous model status
      }
    } catch (e) {
      if (alive.current) setErr(errText(e))
    }
  }, [t])

  useEffect(() => {
    alive.current = true
    armMobileEvents()
    void refresh()
    void getGroqKey().then((k) => { if (alive.current) setKeyPresent(!!k) }).catch(() => {})
    void getCloudFallbackEnabled().then((v) => { if (alive.current) setFallback(v) }).catch(() => {})
    const timer = setInterval(() => { void refresh() }, 5000)
    return () => {
      alive.current = false
      clearInterval(timer)
    }
  }, [refresh])

  const loadApps = useCallback(async () => {
    if (loadingApps) return
    setLoadingApps(true)
    try {
      const list = await listMobileApps()
      if (alive.current) setApps(list)
    } catch (e) {
      if (alive.current) setErr(errText(e))
    } finally {
      if (alive.current) setLoadingApps(false)
    }
  }, [loadingApps])

  const act = async (key: string, fn: () => Promise<MobileControlStatus | void>) => {
    if (busy) return
    setBusy(key)
    try {
      const next = await fn()
      if (next && alive.current) setStatus(next)
      else await refresh()
    } catch (e) {
      if (alive.current) setErr(errText(e))
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  const toggleEnabled = (next: boolean) => {
    void (async () => {
      if (!next) await stopMobileGoal().catch(() => {})
      await act('enabled', async () => {
        const st = await setMobileControlEnabled(next)
        if (next) await clearMobileStop().catch(() => {})
        return st
      })
      if (next) void refresh()
    })()
  }

  const startGoal = async () => {
    // Read the permission live: the status poll may be up to 5 s stale right
    // after the user returns from Android's permission screen.
    let granted = status?.displayOverOtherApps
    try {
      granted = await isMobileDisplayOverOtherApps()
    } catch {
      // keep the polled value
    }
    if (status?.backgroundLaunchNeedsOverlay !== false && granted === false) {
      await showAlert(
        t('mobile.overlayPerm.neededTitle'),
        t('mobile.overlayPerm.neededBody'),
        [
          { text: t('mobile.handoff.notNow'), style: 'cancel' },
          {
            text: t('mobile.overlayPerm.open'),
            onPress: () => {
              void openMobileDisplayOverOtherAppsSettings().catch((e) => setErr(errText(e)))
            },
          },
        ],
      )
      return
    }
    void runMobileGoal(goal)
  }

  const changePolicy = (mode: PolicyMode) => {
    void act('policy', async () => {
      const st = await setMobilePolicyMode(mode)
      if (mode !== 'all' && apps.length === 0) void loadApps()
      return st
    })
  }

  const toggleApp = (pkg: string) => {
    if (!status) return
    const current = new Set(status.policyPackages)
    if (current.has(pkg)) current.delete(pkg)
    else current.add(pkg)
    void act('apps', () => setMobilePolicyPackages(Array.from(current)))
  }

  const pickModel = async () => {
    if (busy) return
    setBusy('import')
    try {
      const r = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: false })
      if (r.canceled || !r.assets?.length) return
      const asset = r.assets[0]
      if (!asset?.uri) return
      const res = await importLocalModel(asset.uri)
      if (!res.ok) throw new Error(res.error || 'Import failed')
      const size = res.modelBytes ?? asset.size ?? 0
      showAlert(t('mobile.import.done'), t('mobile.import.doneBody', { mb: mb(size) }), [
        { text: t('chrome.alert.ok') },
      ])
      await refresh()
    } catch (e) {
      showAlert(t('mobile.import.failed'), errText(e), [{ text: t('chrome.alert.ok') }])
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  const startRunner = async () => {
    if (busy) return
    setBusy('model-start')
    try {
      const next = await startLocalModel(true)
      if (alive.current) setModel(next)
      if (!next.ok) {
        const hint = next.error || t('mobile.model.notRunning')
        const tail = (next.logTail || '').trim().slice(-1200)
        showAlert('Local model', tail ? `${hint}\n\n${tail}` : hint, [{ text: t('chrome.alert.ok') }])
      }
    } catch (e) {
      showAlert('Local model', errText(e), [{ text: t('chrome.alert.ok') }])
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  const stopRunner = async () => {
    if (busy) return
    setBusy('model-stop')
    try {
      const next = await stopLocalModel()
      if (alive.current) setModel(next)
    } catch (e) {
      if (alive.current) setErr(errText(e))
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  const saveGroq = async () => {
    try {
      await setGroqKey(keyDraft)
      setKeyDraft('')
      setKeyPresent(true)
    } catch (e) {
      setErr(errText(e))
    }
  }

  const clearGroq = async () => {
    try {
      await clearGroqKey()
      setKeyPresent(false)
      setKeyDraft('')
    } catch (e) {
      setErr(errText(e))
    }
  }

  const toggleFallback = (next: boolean) => {
    setFallback(next)
    void setCloudFallbackEnabled(next).catch((e) => setErr(errText(e)))
  }

  const taskActive = task.status === 'starting' || task.status === 'running'
  const taskStoppable = taskActive || task.status === 'waiting_user'
  const mode = status?.policyMode ?? 'all'
  const selectedApps = new Set(status?.policyPackages ?? [])
  const tierLabel =
    task.tier === 0
      ? t('mobile.task.tier0')
      : task.tier === 1
        ? t('mobile.task.tier1')
        : task.tier === 2
          ? t('mobile.task.tier2')
          : ''

  const taskLine =
    task.status === 'starting'
      ? t('mobile.task.starting')
      : task.status === 'running'
        ? t('mobile.task.running', { tier: tierLabel || '—', step: task.step })
        : task.status === 'done'
          ? t('mobile.task.done')
          : task.status === 'stopped'
            ? t('mobile.task.stopped')
            : task.status === 'waiting_user'
              ? t('mobile.task.waiting')
              : task.status === 'error'
                ? t('mobile.task.error')
                : ''

  return (
    <SafeAreaView style={s.safe} edges={['top', 'bottom']}>
      <SubBar
        title={t('mobile.title')}
        onBack={() => router.back()}
        right={
          <HeaderButton onPress={() => { void refresh() }} accessibilityLabel={t('mobile.refresh')}>
            <Icon name="refresh-cw" size={18} color={C.textDim} />
          </HeaderButton>
        }
      />
      <KeyboardAwareScrollView
        style={s.scroll}
        contentContainerStyle={s.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <Kicker style={s.kicker}>{t('mobile.kicker')}</Kicker>
        <Txt size={12.5} color={C.textDim} style={s.lead}>{t('mobile.sub')}</Txt>
        {err ? <Txt size={12} color={C.red} style={s.err}>{err}</Txt> : null}

        {/* Setup */}
        <SectionLabel icon="smartphone">{t('mobile.section.setup')}</SectionLabel>
        <Card>
          <ToggleRow
            title={t('mobile.toggle.enabled')}
            subtitle={t('mobile.toggle.enabled.sub')}
            value={!!status?.enabled}
            onChange={toggleEnabled}
            disabled={busy === 'enabled' || !maybeNative()}
          />
          <View style={[s.divider, { marginTop: 10, marginBottom: 6 }]} />
          <ToggleRow
            title={t('mobile.overlay.title')}
            subtitle={t('mobile.overlay.sub')}
            value={!!status?.overlayEnabled}
            onChange={(v) => { void act('overlay', () => setMobileOverlayEnabled(v)) }}
            disabled={!status?.enabled || busy === 'overlay'}
          />
        </Card>

        <Card>
          <View style={[s.rowBetween, { flexDirection: dir.row }]}>
            <View style={s.flex}>
              <Txt size={13} weight="600" color={C.text}>{t('mobile.a11y.title')}</Txt>
            </View>
            <Pill kind={status?.accessibilityEnabled ? 'green' : 'accent'}>
              {status?.accessibilityEnabled ? t('mobile.a11y.on') : t('mobile.a11y.off')}
            </Pill>
          </View>
          <Txt size={11} color={C.textFaint} style={s.subText}>{t('mobile.a11y.restricted.sub')}</Txt>
          <View style={[s.btnRow, { flexDirection: dir.row }]}>
            <PrimaryBtn
              label={t('mobile.a11y.open')}
              small
              style={s.flex}
              onPress={() => { void openMobileAccessibilitySettings().catch((e) => setErr(errText(e))) }}
            />
          </View>
          <View style={[s.btnRow, { flexDirection: dir.row }]}>
            <GhostBtn
              label={t('mobile.a11y.appInfo')}
              small
              style={s.flex}
              onPress={() => { void openMobileAppDetailsSettings().catch((e) => setErr(errText(e))) }}
            />
            <GhostBtn
              label={showRestricted ? t('mobile.handoff.cancel') : t('mobile.a11y.restricted')}
              small
              style={s.flex}
              onPress={() => setShowRestricted((v) => !v)}
            />
          </View>
          {showRestricted ? (
            <View style={s.steps}>
              {[
                t('mobile.a11y.step1'),
                t('mobile.a11y.step2'),
                t('mobile.a11y.step3'),
                t('mobile.a11y.step4'),
                t('mobile.a11y.step5'),
              ].map((line, i) => (
                <Txt key={i} size={11.5} color={C.textDim} style={s.stepLine}>{line}</Txt>
              ))}
            </View>
          ) : null}
        </Card>

        <Card>
          <View style={[s.rowBetween, { flexDirection: dir.row }]}>
            <View style={s.flex}>
              <Txt size={13} weight="600" color={C.text}>{t('mobile.overlayPerm.title')}</Txt>
            </View>
            <Pill kind={status?.displayOverOtherApps ? 'green' : 'accent'}>
              {status?.displayOverOtherApps ? t('mobile.overlayPerm.granted') : t('mobile.overlayPerm.needed')}
            </Pill>
          </View>
          <Txt size={11} color={C.textFaint} style={s.subText}>{t('mobile.overlayPerm.sub')}</Txt>
          <View style={[s.btnRow, { flexDirection: dir.row }]}>
            <GhostBtn
              label={t('mobile.overlayPerm.open')}
              small
              style={s.flex}
              onPress={() => {
                void openMobileDisplayOverOtherAppsSettings().catch((e) => setErr(errText(e)))
              }}
            />
          </View>
        </Card>

        {/* Policy & privacy */}
        <SectionLabel icon="shield-check">{t('mobile.section.policy')}</SectionLabel>
        <Card>
          <Txt size={13} weight="600" color={C.text}>{t('mobile.policy.title')}</Txt>
          <Segmented<PolicyMode>
            options={[
              { key: 'all', label: t('mobile.policy.all') },
              { key: 'allowlist', label: t('mobile.policy.allowlist') },
              { key: 'blocklist', label: t('mobile.policy.blocklist') },
            ]}
            value={mode}
            onChange={changePolicy}
            style={s.segment}
          />
          <Txt size={11} color={C.textFaint} style={s.subText}>
            {t(`mobile.policy.hint.${mode}`)}
          </Txt>
          {mode !== 'all' ? (
            <View style={s.appList}>
              {loadingApps ? (
                <View style={[s.centerRow, { flexDirection: dir.row }]}>
                  <Spinner size="small" color={C.accent} />
                  <Txt size={11} color={C.textFaint}>{t('mobile.policy.loadingApps')}</Txt>
                </View>
              ) : apps.length === 0 ? (
                <Txt size={11} color={C.textFaint}>{t('mobile.policy.noApps')}</Txt>
              ) : (
                apps.slice(0, 200).map((app) => {
                  const on = selectedApps.has(app.package)
                  return (
                    <Pressable
                      key={app.package}
                      onPress={() => toggleApp(app.package)}
                      style={({ pressed }) => [
                        s.appRow,
                        { flexDirection: dir.row },
                        on && s.appRowOn,
                        pressed && s.pressed,
                      ]}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: on }}
                      accessibilityLabel={app.label}
                      disabled={busy === 'apps'}
                    >
                      <Txt size={12.5} weight={on ? '700' : '500'} color={on ? C.accentText : C.text} style={s.flex}>
                        {app.label}
                      </Txt>
                      <Txt mono size={9.5} color={C.textFaint} numberOfLines={1}>
                        {app.package}
                      </Txt>
                    </Pressable>
                  )
                })
              )}
            </View>
          ) : null}
          <View style={[s.divider, { marginTop: 10, marginBottom: 6 }]} />
          <ToggleRow
            title={t('mobile.trace.title')}
            subtitle={t('mobile.trace.sub')}
            value={!!status?.traceEnabled}
            onChange={(v) => { void act('trace', () => setMobileTraceEnabled(v)) }}
            disabled={!maybeNative() || busy === 'trace'}
          />
        </Card>

        {/* Models */}
        <SectionLabel icon="cpu">{t('mobile.section.model')}</SectionLabel>
        <Card>
          <Txt size={13} weight="600" color={C.text}>{t('mobile.model.title')}</Txt>
          <Txt size={11} color={C.textFaint} style={s.subText}>{t('mobile.model.sub')}</Txt>
          <View style={[s.rowBetween, { flexDirection: dir.row, marginTop: 8 }]}>
            <Txt size={11.5} color={C.textDim} style={s.flex}>
              {model?.modelPresent
                ? t('mobile.model.present', { mb: mb(model?.modelBytes ?? 0) })
                : t('mobile.model.missing')}
            </Txt>
            <Pill kind={model?.running ? 'green' : model?.starting ? 'accent' : 'accent'}>
              {model?.running
                ? t('mobile.model.running')
                : model?.starting
                  ? t('mobile.model.starting')
                  : t('mobile.model.stopped')}
            </Pill>
          </View>
          <Txt size={10.5} color={C.textFaint} style={s.subText}>
            {t('mobile.model.server', {
              state: model?.serverPresent ? t('mobile.model.server.present') : t('mobile.model.server.missing'),
            })}
          </Txt>
          <Txt size={10.5} color={C.textFaint} style={s.subText}>
            {t('mobile.model.guest', {
              state: model?.guestInstalled ? t('mobile.model.guest.installed') : t('mobile.model.guest.missing'),
            })}
          </Txt>
          {model?.running ? (
            <Txt size={10.5} mono color={C.textFaint} style={s.subText}>
              {t('mobile.model.runningAt', { url: model.baseUrl })}
            </Txt>
          ) : null}
          {model?.error ? <Txt size={11} color={C.red} style={s.subText}>{model.error}</Txt> : null}
          {!model?.running && model?.lastExit ? (
            <Txt size={10.5} color={C.red} style={s.subText}>{model.lastExit}</Txt>
          ) : null}
          <Txt size={10.5} color={C.textFaint} style={s.subText}>{t('mobile.model.hint')}</Txt>
          <View style={[s.btnRow, { flexDirection: dir.row }]}>
            <GhostBtn
              label={busy === 'import' ? '…' : t('mobile.model.import')}
              small
              style={s.flex}
              onPress={() => { void pickModel() }}
              disabled={!!busy}
            />
          </View>
          <View style={[s.btnRow, { flexDirection: dir.row }]}>
            <PrimaryBtn
              label={model?.serverPresent ? t('mobile.model.start') : t('mobile.model.startInstall')}
              small
              style={s.flex}
              onPress={() => { void startRunner() }}
              disabled={!!busy}
            />
            <GhostBtn
              label={t('mobile.model.stop')}
              small
              onPress={() => { void stopRunner() }}
              disabled={!!busy || !model?.running}
            />
          </View>
        </Card>

        <Card>
          <ToggleRow
            title={t('mobile.cloud.title')}
            subtitle={t('mobile.cloud.sub')}
            value={fallback}
            onChange={toggleFallback}
          />
          <Txt size={11} weight="600" color={C.textDim} style={{ marginTop: 8 }}>{t('mobile.cloud.keyLabel')}</Txt>
          <Field
            value={keyDraft}
            onChangeText={setKeyDraft}
            placeholder={t('mobile.cloud.keyPlaceholder')}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            ltr
            wrapStyle={s.field}
            accessibilityLabel={t('mobile.cloud.keyLabel')}
          />
          <Txt size={10.5} color={keyPresent ? C.green : C.textFaint} style={s.subText}>
            {keyPresent ? t('mobile.cloud.keySaved') : t('mobile.cloud.keyMissing')}
          </Txt>
          <View style={[s.btnRow, { flexDirection: dir.row }]}>
            <PrimaryBtn
              label={t('mobile.cloud.keySave')}
              small
              style={s.flex}
              onPress={() => { void saveGroq() }}
              disabled={!keyDraft.trim()}
            />
            <GhostBtn
              label={t('mobile.cloud.keyClear')}
              small
              onPress={() => { void clearGroq() }}
              disabled={!keyPresent}
            />
          </View>
        </Card>

        {/* Run */}
        <SectionLabel icon="play">{t('mobile.section.run')}</SectionLabel>
        <Card>
          <Txt size={13} weight="600" color={C.text}>{t('mobile.goal.title')}</Txt>
          <Field
            value={goal}
            onChangeText={setGoal}
            placeholder={t('mobile.goal.placeholder')}
            wrapStyle={s.field}
            accessibilityLabel={t('mobile.goal.title')}
            multiline
          />
          <View style={[s.btnRow, { flexDirection: dir.row }]}>
            <PrimaryBtn
              label={t('mobile.goal.run')}
              small
              style={s.flex}
              disabled={taskActive || !status?.enabled || !goal.trim() || !maybeNative()}
              onPress={() => { void startGoal() }}
            />
            <GhostBtn
              label={t('mobile.goal.stop')}
              small
              onPress={() => { void stopMobileGoal() }}
              disabled={!taskStoppable}
            />
          </View>
          <Txt size={10.5} color={C.textFaint} style={s.subText}>{t('mobile.goal.hint')}</Txt>
          {voice.busy === 'recording' ? (
            <Txt size={11} color={C.accent} style={s.subText}>{t('mobile.ptt.recording')}</Txt>
          ) : voice.busy === 'transcribing' ? (
            <Txt size={11} color={C.accent} style={s.subText}>{t('mobile.ptt.transcribing')}</Txt>
          ) : voice.error ? (
            <Txt size={11} color={C.red} style={s.subText}>{t('mobile.ptt.failed')}: {voice.error}</Txt>
          ) : null}
          {taskLine ? (
            <View style={[s.taskBox, { flexDirection: dir.row }]}>
              <View style={s.flex}>
                <Txt size={12} weight="700" color={C.text}>{taskLine}</Txt>
                {task.lastAction ? (
                  <Txt size={10.5} color={C.textFaint} style={s.subText}>
                    {t('mobile.task.lastAction', { action: task.lastAction })}
                  </Txt>
                ) : null}
                {task.summary ? <Txt size={11} color={C.textDim} style={s.subText}>{task.summary}</Txt> : null}
                {task.error ? <Txt size={11} color={C.red} style={s.subText}>{task.error}</Txt> : null}
                {(task.trail ?? []).slice(-8).map((line, i) => (
                  <Txt key={i} size={9.5} mono color={C.textFaint} style={s.trailLine} numberOfLines={1}>
                    {line}
                  </Txt>
                ))}
              </View>
            </View>
          ) : null}
        </Card>
        <Txt size={10.5} color={C.textFaint} style={s.footer}>{t('mobile.safety.sub')}</Txt>
      </KeyboardAwareScrollView>
    </SafeAreaView>
  )
}

const makeS = () =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: C.bg },
    scroll: { flex: 1 },
    scrollContent: { paddingTop: 12, paddingHorizontal: 14, paddingBottom: 36 },
    kicker: { textTransform: 'uppercase', marginBottom: 4 },
    lead: { lineHeight: 18, marginBottom: 10 },
    err: { marginBottom: 8 },
    flex: { flex: 1, minWidth: 0 },
    dim: { opacity: 0.5 },
    toggleRow: { alignItems: 'center', gap: 10 },
    subText: { marginTop: 3, lineHeight: 16 },
    divider: { height: 1, backgroundColor: C.border },
    rowBetween: { alignItems: 'center', gap: 8 },
    btnRow: { alignItems: 'center', gap: 8, marginTop: 8 },
    segment: { marginTop: 8 },
    steps: { marginTop: 10 },
    stepLine: { lineHeight: 18, marginBottom: 2 },
    appList: { marginTop: 8 },
    appRow: { alignItems: 'center', gap: 8, paddingVertical: 8, paddingHorizontal: 8, borderRadius: 9 },
    appRowOn: { backgroundColor: C.accentSoft },
    pressed: { opacity: 0.72 },
    centerRow: { alignItems: 'center', gap: 8, paddingVertical: 8 },
    field: { marginTop: 8 },
    taskBox: { marginTop: 10, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: C.border, backgroundColor: C.bgElev },
    trailLine: { marginTop: 2 },
    footer: { marginTop: 14, lineHeight: 16 },
  })
