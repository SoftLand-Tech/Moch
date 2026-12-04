import React, { useCallback, useEffect, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
// BUG-133: desc + multiline SOUL inputs had zero avoidance (Save row and the
// danger zone sat under the IME), and the missing keyboardShouldPersistTaps
// made the first tap on Save just dismiss the keyboard (RN default ≡ 'never').
// KeyboardAwareScrollView fixes both: viewport above the keys, focused field
// scrolled in, taps delivered while the IME is open.
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useLocalSearchParams, useRouter } from 'expo-router'
import {
  Card,
  Field,
  IconTile,
  Kicker,
  ListGroup,
  Pill,
  PrimaryBtn,
  Row,
  SectionLabel,
  Spinner,
  Tag,
  Txt,
} from '../src/components/ui'
import { Icon } from '../src/components/Icon'
import { showAlert } from '../src/components/AlertDialog'
import { C, useStyles } from '../src/lib/theme'
import { rpc } from '../src/lib/gateway'
import { fleetProfiles, refreshFleet, setActiveBot } from '../src/lib/fleet'
import { openBotChat } from '../src/lib/botChat'
import { relativeAge, taskSessionRows, type TaskSessionRow } from '../src/lib/botRosterMeta'
import { openServerSession } from '../src/lib/chat'
import { useDir, useT } from '../src/lib/strings'
import { useStore } from '@nanostores/react'

/**
 * Bot detail (M9.2): SOUL viewer/editor, description, freeze, chat hand-off,
 * delete wizard (§2.7/§2.1 — tombstone stops schedules by construction;
 * kanban reassignment lands with M9.4 and the wizard says so).
 *
 * Redesign (mockup screen 13 — presented as a root-stack modal): custom header
 * (Back / name + brand / round chat button), optional no-provider amber card,
 * Job + SOUL fields, save row with saved pill, and the 3-tap armed danger
 * zone. The root ScreenShell is intentionally not used here — the mockup's
 * modal header replaces it while keeping the same navigation behavior.
 */
export default function BotDetail() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const router = useRouter()
  const { name } = useLocalSearchParams<{ name?: string }>()
  const bot = name ?? ''
  const profiles = useStore(fleetProfiles)
  // Native Bot Mode identity: the marker title is what the roster calls this
  // bot; the folder id stays the RPC handle (profiles.* take `name`).
  const profile = profiles.find((p) => p.name === bot)
  const botTitle = profile?.title || bot
  // Hero portrait derived from the real roster profile (no new data).
  const initial = (botTitle || bot || '?').replace(/^@/, '').trim().charAt(0).toUpperCase() || '?'
  const [soul, setSoul] = useState<string>('')
  const [desc, setDesc] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(0)
  const [deleting, setDeleting] = useState(false)
  const [noProvider, setNoProvider] = useState(false)
  const [mirroring, setMirroring] = useState(false)
  const [opening, setOpening] = useState(false)
  const [tasks, setTasks] = useState<TaskSessionRow[]>([]) 
  const [tasksLoading, setTasksLoading] = useState(false)

  const load = useCallback(async () => {
    if (!bot) return
    try {
      // BUG-108: the `profiles.*` family resolves `params["name"]`
      // (`tui_gateway/methods_profiles.py::_resolve_profile` — 4063 "name
      // required" otherwise); only the `moch.*` family takes `profile`. This
      // screen sent `profile`, so describe failed silently (the editor opened
      // blank for a bot that has a description and a SOUL) and configure was a
      // silent no-op on Save. `profiles.create` in fleet.ts has always used
      // `name` — this is the same contract.
      const res = await rpc<{ result?: { soul?: string; description?: string } }>(
        'profiles.describe', { name: bot }, 15000)
      const r = (res as { result?: { soul?: string; description?: string } }).result ?? res
      setSoul((r as { soul?: string }).soul ?? '')
      setDesc((r as { description?: string }).description ?? '')
      setNoProvider(!((r as { model?: { provider?: string } }).model?.provider))
    } catch {
      // profile listing stays authoritative; editor starts blank on failure
    } finally {
      setLoading(false)
    }
    // Hermes-side task sessions: separate from the canonical Bot Chat. Shown
    // read-only so legacy/side conversations stay reachable (they are not
    // chats in the drawer anymore) and so a task session is visibly NOT the
    // bot's permanent home. Moch (the default bot) has none of its own here —
    // the launch profile's ordinary sessions are the Sessions surface.
    if (bot === 'default') {
      setTasks([])
      setTasksLoading(false)
      return
    }
    setTasksLoading(true)
    try {
      const res = await rpc<{ sessions?: unknown[] }>('session.list', { profile: bot, limit: 50 }, 15000)
      setTasks(taskSessionRows(res?.sessions))
    } catch {
      setTasks([])
    } finally {
      setTasksLoading(false)
    }
  }, [bot])

  useEffect(() => { void load() }, [load])

  const save = async () => {
    if (saving) return
    setSaving(true)
    try {
      await rpc('profiles.configure', { name: bot, soul, description: desc }, 20000)
      setSavedAt(Date.now())
      void refreshFleet()
    } catch (e) {
      // #107: try/finally with no catch let the rejection escape as an
      // unhandled promise (silent on some surfaces) while the stale
      // "saved" indicator stayed up from an earlier success.
      setSavedAt(null)
      showAlert(t('bot.save.failed', { why: e instanceof Error ? e.message : String(e) }))
    } finally {
      setSaving(false)
    }
  }

  const connectProvider = async () => {
    if (mirroring) return
    setMirroring(true)
    try {
      const res = await rpc<{ mirrored?: string[] }>(
        'moch.profiles.mirror_model_key', { profile: bot }, 15000)
      const keys = res.mirrored ?? []
      showAlert(
        keys.length ? t('bot.provider.connected.title') : t('bot.provider.nothing.title'),
        keys.length
          ? t('bot.provider.connected.body', { keys: keys.join(', ') })
          : t('bot.provider.nothing.body'),
      )
      setNoProvider(false)
    } catch (e) {
      showAlert(t('bot.provider.failed.title'), e instanceof Error ? e.message : String(e))
    } finally {
      setMirroring(false)
    }
  }

  // BUG-110 (second cause): the guard used to read `confirmDelete < 2`, but the
  // second tap calls doDelete() from the render where confirmDelete is still 1 —
  // React state updates are async, so the guard returned immediately and the
  // delete never fired (the button then sat on "deleting…" until the screen was
  // remounted). Verified on device: two taps left the bot in /api/profiles while
  // the same RPC called directly returned {"deleted": "…"}. Only `deleting`
  // guards now; the armed tap is the confirmation.
  const doDelete = async () => {
    if (deleting) return
    setDeleting(true)
    try {
      await rpc('moch.profiles.delete', { profile: bot, confirm: true }, 20000)
      await setActiveBot(null)
      void refreshFleet()
      router.back()
    } catch (e) {
      // #107: surface the failure instead of swallowing it, and re-arm the
      // wizard — otherwise the button sat on "Tap again to confirm deletion"
      // with nothing to tap into.
      setConfirmDelete(0)
      showAlert(t('bot.delete.failed', { why: e instanceof Error ? e.message : String(e) }))
    } finally {
      setDeleting(false)
    }
  }

  // Canonical Bot Chat hand-off (UI-1): a bot's row opens its ONE forever-chat
  // (`Bot Chat`), never a fresh per-visit session. openBotChat resolves the
  // exact-title chat, mints it only when the profile truly has none, and
  // single-flights per profile — so a double-tap cannot mint two.
  const openChat = () => {
    if (!bot || opening) return
    router.navigate('/(tabs)/chat')
    void openBotChat(bot).catch((e) => {
      showAlert(t('bot.chat.failed', { why: e instanceof Error ? e.message : String(e) }))
    })
  }

  // Task sessions belong to the bot profile but are NOT the Bot Chat: they open
  // as ordinary chats (launch identity, bot pill cleared) with a banner naming
  // the bot, and never replace/reset the canonical conversation.
  const openTask = (id: string) => {
    if (!id) return
    router.navigate('/(tabs)/chat')
    void openServerSession(id, {
      profile: bot,
      banner: t('bot.tasks.banner', { name: botTitle || bot }),
    }).catch((e) => {
      showAlert(t('bot.tasks.failed', { why: e instanceof Error ? e.message : String(e) }))
    })
  }

  const armed = confirmDelete > 0 || deleting
  // Hero state derived from the real roster profile (no new data).
  const state = profile?.frozen
    ? { kind: 'gray' as const, label: t('bot.state.frozen') }
    : noProvider
      ? { kind: 'amber' as const, label: t('bot.state.needsProvider') }
      : { kind: 'green' as const, label: t('bot.state.ready') }
  const deleteLabel = deleting
    ? t('bot.delete.actionDoing')
    : confirmDelete === 0
      ? t('bot.delete.action')
      : t('bot.delete.actionConfirm')

  return (
    <SafeAreaView style={s.safe} edges={['top', 'bottom']}>
      {/* Bar chrome (showcase #bot/edit): back arrow, centred bot name, chat
          and the save action. The scroll body below owns the hero and fields. */}
      <View style={[s.header, { flexDirection: dir.row }]}>
        <Pressable
          onPress={() => router.back()}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={t('common.back')}
          style={({ pressed }) => [s.backBtn, pressed && s.pressed]}
        >
          <Icon name={dir.icon.back} size={20} color={C.text} />
        </Pressable>
        <View style={s.titleBlock}>
          <Txt size={15} weight="600" center numberOfLines={1} style={s.titleName}>
            {botTitle || t('bot.fallbackName')}
          </Txt>
        </View>
        <View style={[s.headerActions, { flexDirection: dir.row }]}>
          <Pressable
            onPress={openChat}
            disabled={opening}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={t('bot.chat', { name: botTitle || bot })}
            style={({ pressed }) => [s.chatBtn, pressed && s.pressed]}
          >
            {opening ? (
              <Spinner size="small" color={C.accent} />
            ) : (
              <Icon name="message-square" size={19} color={C.text} />
            )}
          </Pressable>
          <PrimaryBtn
            label={t('bot.save.cta')}
            onPress={save}
            disabled={saving || loading}
            small
            style={s.saveBtn}
          >
            {saving ? (
              <Spinner size="small" color={C.onAccent} />
            ) : (
              <Txt size={12} weight="500" color={C.onAccent} numberOfLines={1}>
                {t('bot.save.cta')}
              </Txt>
            )}
          </PrimaryBtn>
        </View>
      </View>

      {loading ? (
        <View style={s.spinWrap}>
          <Spinner />
        </View>
      ) : (
        <KeyboardAwareScrollView
          style={s.scroll}
          contentContainerStyle={s.body}
          keyboardShouldPersistTaps="handled"
        >
          {/* Hero: portrait, handle, live state tag and the job line. */}
          <View style={[s.hero, { flexDirection: dir.row }]}>
            <IconTile letter={initial} size="lg" />
            <View style={s.heroBody}>
              <View style={[s.heroTop, { flexDirection: dir.row }]}>
                <Txt size={15.5} weight="700" numberOfLines={1} style={s.heroHandle}>
                  @{bot}
                </Txt>
                <Tag kind={state.kind}>{state.label}</Tag>
              </View>
              <Txt size={11.5} color={C.textFaint} numberOfLines={2}>
                {desc || profile?.description || t('bot.jobPlaceholder')}
              </Txt>
              {savedAt ? (
                <Pill kind="green">{t('bot.savedBadge')}</Pill>
              ) : (
                <Txt size={10} color={C.textFaint}>{t('bot.synced')}</Txt>
              )}
            </View>
          </View>

          {noProvider ? (
            <Card style={s.warnCard}>
              <View style={[s.warnHead, { flexDirection: dir.row }]}>
                <Icon name="triangle-alert" size={15} color={C.amber} />
                <Txt size={12.5} weight="700" color={C.amber} style={s.warnTitle}>
                  {t('bot.noprov.title')}
                </Txt>
              </View>
              <Txt size={11.5} color={C.textDim} style={s.warnBody}>
                {t('bot.noprov.body')}
              </Txt>
              <PrimaryBtn
                small
                label={t('bot.noprov.cta')}
                onPress={connectProvider}
                disabled={mirroring}
                style={s.warnBtn}
                children={mirroring ? <Spinner size="small" color={C.onAccent} /> : undefined}
              />
            </Card>
          ) : null}

          <View style={[s.fieldHead, { flexDirection: dir.row }]}>
            <Kicker style={s.inlineKicker}>{t('bot.jobKicker')}</Kicker>
            <Txt size={10.5} color={C.textFaint} numberOfLines={1} style={s.hint}>
              {t('bot.jobHint')}
            </Txt>
          </View>
          <Field
            value={desc}
            onChangeText={setDesc}
            placeholder={t('bot.jobPlaceholder')}
          />

          <View style={[s.fieldHead, { flexDirection: dir.row }]}>
            <Kicker style={s.inlineKicker}>{t('bot.soulKicker')}</Kicker>
            <Txt size={10.5} color={C.textFaint} numberOfLines={1} style={s.hint}>
              {t('bot.soulHint')}
            </Txt>
          </View>
          <Field
            value={soul}
            onChangeText={setSoul}
            multiline
            textAlignVertical="top"
            style={s.soulInput}
          />

          <SectionLabel icon="message-square">{t('bot.tasks.kicker')}</SectionLabel>
          <Txt size={11} color={C.textFaint} style={s.tasksHint}>
            {t('bot.tasks.hint')}
          </Txt>
          {tasksLoading ? (
            <View style={s.tasksSpin}>
              <Spinner size="small" />
            </View>
          ) : tasks.length === 0 ? (
            <Txt size={11.5} color={C.textDim}>{t('bot.tasks.empty')}</Txt>
          ) : (
            <ListGroup>
              {tasks.map((task) => (
                <Row
                  key={task.id}
                  lead={<IconTile name="message-square" size="sm" />}
                  title={task.title || t('bot.tasks.untitled')}
                  subtitle={task.preview || undefined}
                  end={<Txt size={10.5} mono color={C.textFaint}>{relativeAge(task.lastActiveTs)}</Txt>}
                  onPress={() => { void openTask(task.id) }}
                  accessibilityLabel={task.title || t('bot.tasks.untitled')}
                />
              ))}
            </ListGroup>
          )}

          {bot !== 'default' ? (
            <>
              <SectionLabel icon="triangle-alert">{t('bot.delete.title')}</SectionLabel>
              <Txt size={11.5} color={C.textDim} style={s.dangerBody}>
                {t('bot.delete.desc', { name: bot })}
              </Txt>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={deleteLabel}
                accessibilityState={{ disabled: deleting }}
                disabled={deleting}
                onPress={() => {
                  if (confirmDelete === 0) { setConfirmDelete(1); return }
                  if (confirmDelete === 1) { setConfirmDelete(2); void doDelete() }
                }}
                style={[s.deleteBtn, { flexDirection: dir.row }, armed && s.deleteArmed]}
              >
                <Icon name="trash-2" size={15} color={armed ? '#FFFFFF' : C.red} />
                <Txt size={12.5} weight="700" center color={armed ? '#FFFFFF' : C.red}>
                  {deleteLabel}
                </Txt>
              </Pressable>
            </>
          ) : null}
        </KeyboardAwareScrollView>
      )}
    </SafeAreaView>
  )
}

const makeS = () =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: C.bg },
    // Bar chrome: back arrow (start), centred title, chat + save (end).
    header: {
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 46,
      paddingVertical: 5,
      paddingHorizontal: 12,
      borderBottomWidth: 1,
      borderBottomColor: C.border,
    },
    backBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
    titleBlock: { flex: 1, minWidth: 0, alignItems: 'center', justifyContent: 'center' },
    titleName: { maxWidth: '100%' },
    headerActions: { alignItems: 'center', gap: 6, flexShrink: 0 },
    chatBtn: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
    saveBtn: { minHeight: 30, paddingHorizontal: 10, borderRadius: 8 },
    scroll: { flex: 1 },
    spinWrap: { marginTop: 24, alignItems: 'center' },
    body: { paddingTop: 10, paddingHorizontal: 14, paddingBottom: 24 },

    // Hero: portrait, handle + state, job.
    hero: {
      alignItems: 'center',
      gap: 10,
      padding: 10,
      marginBottom: 10,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.bgCard,
    },
    heroBody: { flex: 1, minWidth: 0, gap: 3 },
    heroTop: { alignItems: 'center', gap: 7 },
    heroHandle: { flexShrink: 1, minWidth: 0 },

    warnCard: {
      backgroundColor: C.amberSoft,
      borderColor: 'rgba(245,165,36,0.35)',
    },
    warnHead: { alignItems: 'center', gap: 6, marginBottom: 4 },
    warnTitle: { flexShrink: 1 },
    warnBody: { marginBottom: 8, lineHeight: 17 },
    warnBtn: { alignSelf: 'flex-start', minHeight: 28, paddingHorizontal: 12 },

    fieldHead: { alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 14 },
    inlineKicker: { marginTop: 0, marginBottom: 0, marginHorizontal: 0, flexShrink: 0 },
    hint: { flexShrink: 1 },
    soulInput: { minHeight: 112, lineHeight: 19 },

    tasksHint: { lineHeight: 16, marginTop: 6, marginBottom: 8 },
    tasksSpin: { paddingVertical: 8 },
    dangerBody: { lineHeight: 17, marginTop: 2, marginBottom: 10 },
    deleteBtn: {
      width: '100%',
      paddingVertical: 9,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: C.red,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
    },
    deleteArmed: { backgroundColor: C.red },
    pressed: { opacity: 0.55 },
  })
