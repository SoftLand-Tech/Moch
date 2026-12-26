import React, { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useStore } from '@nanostores/react'
import { useRouter } from 'expo-router'
import { ScreenShell } from '../../src/components/ScreenShell'
import {
  DataChip,
  Elev,
  Field,
  FilterChip,
  GhostBtn,
  HeaderButton,
  IconTile,
  ListGroup,
  PillBtn,
  PrimaryBtn,
  ProjectCard,
  Row,
  ScreenScroll,
  SectionLabel,
  SheetBackdrop,
  SheetCard,
  SheetGrabber,
  SheetHeader,
  SheetTabs,
  Spinner,
  Tag,
  Toggle,
  Txt,
} from '../../src/components/ui'
import { Icon } from '../../src/components/Icon'
import { MochiMark } from '../../src/components/MochiMark'
import { BotAvatar } from '../../src/components/BotAvatar'
import { C, useStyles } from '../../src/lib/theme'
import { useDir, useT } from '../../src/lib/strings'
import {
  CreateChecklist,
  DEFAULT_CHECKLIST,
  LaunchSkill,
  createProfile,
  fleetError,
  fleetProfiles,
  fleetStatusAtom,
  freezeProfile,
  listLaunchSkills,
  loadCreateDefaults,
  refreshFleet,
  saveCreateDefaults,
  seedHasSkips,
  slugifyName,
  soulDraft,
  FleetProfile,
} from '../../src/lib/fleet'
import { isConnected } from '../../src/lib/gateway'
import { openBotChat } from '../../src/lib/botChat'
import {
  EMPTY_WOLFPACK_STATE,
  STARTER_SQUADS,
  SquadSpec,
  WOLFPACK_CHECKIN_TARGET,
  WOLFPACK_ROAST_PROFILE,
  WolfpackShieldState,
  activateWolfpackShield,
  clearExpiredWolfpackShield,
  createSquadProfiles,
  isWolfpackShieldActive,
  reconcileWolfpackUnfreeze,
  recordWolfpackCheckIn,
  remainingShieldHours,
  squadMembership,
} from '../../src/lib/fleetSquads'
import { showAlert } from '../../src/components/AlertDialog'

/** §2.7 starter templates: tappable job seeds — zero typing path. */
const STARTERS: { labelKey: string; jobKey: string; icon: 'search' | 'tag' | 'code' | 'lock' }[] = [
  { labelKey: 'fleet.starter.research', jobKey: 'fleet.starter.research.job', icon: 'search' },
  { labelKey: 'fleet.starter.deals', jobKey: 'fleet.starter.deals.job', icon: 'tag' },
  { labelKey: 'fleet.starter.code', jobKey: 'fleet.starter.code.job', icon: 'code' },
  { labelKey: 'fleet.starter.journal', jobKey: 'fleet.starter.journal.job', icon: 'lock' },
]

/**
 * Fleet (M9.2): the bots surface. Feature-detected (B12): with no profiles the
 * screen is a friendly entry point; the chat experience never changes. Runtime
 * status (queue/waiting) renders only when the gateway runs the fleet runtime.
 *
 * Redesign (showcase `#fleet/list` · `#fleet/create`): the runtime queue strip
 * and the bot cards (portrait, `@name` + Frozen tag, job line, chat/model data
 * chips, state tag + Chat / Freeze actions), a section row with the count and
 * the New bot action, and the create flow as the reference sheet (starter tabs,
 * the job field, the BUG-139 checklist rows with toggles).
 */
export default function Fleet() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const router = useRouter()
  const online = useStore(isConnected)
  const profiles = useStore(fleetProfiles)
  const status = useStore(fleetStatusAtom)
  const error = useStore(fleetError)
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [job, setJob] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  // A Chat tap resumes the bot's canonical `Bot Chat` (never a fresh session).
  const [opening, setOpening] = useState<string | null>(null)
  // BUG-139 creation checklist: persisted defaults, launch-skill picker.
  const [checklist, setChecklist] = useState<CreateChecklist>(DEFAULT_CHECKLIST)
  const [skillsList, setSkillsList] = useState<LaunchSkill[]>([])
  const [skillsLoaded, setSkillsLoaded] = useState(false)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [createErr, setCreateErr] = useState('')
  const [partial, setPartial] = useState(false)
  const [squadFeedback, setSquadFeedback] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null)
  const [shield, setShield] = useState<WolfpackShieldState>(EMPTY_WOLFPACK_STATE)
  const [shieldExpiredNote, setShieldExpiredNote] = useState(false)
  // Guards the expiry/unfreeze reconciliation so AppState + timer + mount
  // cannot run it concurrently and double-unfreeze or lose the pending flag.
  const shieldReconciling = useRef(false)

  const reconcileShield = useCallback(async (opts?: { unfreeze?: boolean }) => {
    if (shieldReconciling.current) return
    shieldReconciling.current = true
    try {
      if (opts?.unfreeze) {
        const res = await reconcileWolfpackUnfreeze(freezeProfile)
        setShield(res.state)
        if (res.unfrozen) {
          setShieldExpiredNote(true)
        }
        if (res.error) {
          // Gateway unfreeze or persistence failed: keep the pending CTA and
          // tell the user rather than leaving roastbot silently frozen.
          showAlert(t('fleet.wolfpack.unfreezeFailed', { why: res.error }))
        }
        return
      }
      const cleared = await clearExpiredWolfpackShield()
      setShield(cleared.state)
      if (cleared.expired) setShieldExpiredNote(true)
      if (cleared.storageError) {
        showAlert(t('fleet.wolfpack.storageFailed', { why: cleared.storageError }))
      }
    } finally {
      shieldReconciling.current = false
    }
  }, [t])

  useEffect(() => {
    void reconcileShield()
  }, [reconcileShield])

  // Reconcile on foreground (AppState change) and with a bounded timer while a
  // shield is active, so a 24h expiry is noticed without an app restart.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') void reconcileShield({ unfreeze: true })
    })
    return () => sub.remove()
  }, [reconcileShield])

  useEffect(() => {
    if (!shield.shieldActiveUntil) return
    const delay = Math.max(1000, shield.shieldActiveUntil - Date.now())
    const timer = setTimeout(() => {
      void reconcileShield({ unfreeze: true })
    }, delay)
    return () => clearTimeout(timer)
  }, [shield.shieldActiveUntil, reconcileShield])

  const refresh = useCallback(() => {
    if (!online) return
    void refreshFleet().finally(() => setLoading(false))
  }, [online])

  useEffect(refresh, [refresh])

  // Open the create sheet → restore the user's last checklist + fetch skills
  // (moch.skills.list; older gateways answer nothing and the picker renders
  // its empty state — the checklist never blocks creation).
  useEffect(() => {
    if (!creating) return
    void loadCreateDefaults().then(setChecklist)
    if (!skillsLoaded) {
      void listLaunchSkills().then((l) => {
        setSkillsList(l)
        setSkillsLoaded(true)
      })
    }
  }, [creating, skillsLoaded])

  const frozenSet = new Set((status?.profiles ?? []).filter((p) => p.frozen).map((p) => p.name))

  const create = async () => {
    if (!job.trim() || busy) return
    setBusy('create')
    setCreateErr('')
    setPartial(false)
    try {
      const name = slugifyName(job)
      const r = await createProfile({
        name,
        description: job.trim(),
        soul: soulDraft(job, name),
        checklist,
      })
      if (!r.ok) {
        setCreateErr(t('fleet.create.err', { why: r.error ?? 'profiles.create refused' }))
        return
      }
      // Bot exists — seeding outcome is best-effort and reported, never fatal.
      if (r.seedError) {
        setCreateErr(t('fleet.create.err', { why: r.seedError }))
      } else if (r.seed && seedHasSkips(r.seed)) {
        setPartial(true)
      }
      void saveCreateDefaults(checklist)
      setJob('')
      setCreating(false)
    } catch (e) {
      setCreateErr(t('fleet.create.err', { why: e instanceof Error ? e.message : String(e) }))
    } finally {
      setBusy(null)
    }
  }

  const toggleFreeze = async (pf: FleetProfile) => {
    if (busy) return
    setBusy(pf.name)
    try {
      await freezeProfile(pf.name, !frozenSet.has(pf.name))
    } catch (e) {
      // #106: freeze/unfreeze failure used to vanish (no catch) — the row
      // just went back to normal with no hint the state never changed.
      showAlert(t('fleet.freeze.failed', { name: pf.name, why: e instanceof Error ? e.message : String(e) }))
    } finally {
      setBusy(null)
    }
  }

  const createSquad = async (squad: SquadSpec) => {
    if (!online || busy) return
    setBusy(`squad:${squad.id}`)
    setSquadFeedback(null)
    try {
      const defaults = await loadCreateDefaults()
      const res = await createSquadProfiles({
        squad,
        existingNames: profiles.map((p) => p.name),
        checklist: defaults,
        createOne: createProfile,
        describeBot: (bot) => t(bot.descriptionKey),
      })
      const squadTitle = t(squad.titleKey)
      let kind: 'ok' | 'warn' | 'err' = 'ok'
      let text = ''
      if (res.created.length > 0 && res.failed.length > 0) {
        kind = 'warn'
        text = t('fleet.squads.partial', {
          created: res.created.length,
          failed: res.failed.length,
          why: res.failed.map((f) => `@${f.slug} (${f.error})`).join(', '),
        })
      } else if (res.failed.length > 0) {
        kind = 'err'
        text = t('fleet.squads.allFailed', {
          squad: squadTitle,
          why: res.failed.map((f) => `@${f.slug} (${f.error})`).join(', '),
        })
      } else if (res.created.length > 0 && res.skipped.length > 0) {
        text = t('fleet.squads.createdWithSkipped', {
          created: res.created.length,
          skipped: res.skipped.length,
        })
      } else {
        text = t('fleet.squads.created', {
          created: res.created.length,
          squad: squadTitle,
        })
      }
      if (res.seedWarnings.length > 0) {
        if (kind === 'ok') kind = 'warn'
        text += ` ${t('fleet.squads.seedWarn', { names: res.seedWarnings.map((n) => `@${n}`).join(', ') })}`
      }
      setSquadFeedback({ kind, text })
    } finally {
      setBusy(null)
    }
  }

  const checkInWolfpack = async () => {
    if (busy) return
    setShieldExpiredNote(false)
    setBusy('wolfpack-checkin')
    try {
      // Serialized read-modify-write: rapid taps queue inside the storage
      // layer, so each increment is computed from the latest persisted state
      // and none are lost to an overlapping load/save race.
      const next = await recordWolfpackCheckIn()
      setShield(next)
    } catch (e) {
      // Storage write failed: the increment may not have stuck. Surface it
      // instead of silently dropping the tap.
      showAlert(t('fleet.wolfpack.storageFailed', {
        why: e instanceof Error ? e.message : String(e),
      }))
      // Re-read whatever did persist so the UI matches storage.
      void reconcileShield()
    } finally {
      setBusy(null)
    }
  }

  const unfreezeRoastbot = async () => {
    if (busy) return
    setBusy('wolfpack-unfreeze')
    try {
      const res = await reconcileWolfpackUnfreeze(freezeProfile)
      setShield(res.state)
      if (res.unfrozen) {
        setShieldExpiredNote(true)
        setSquadFeedback({ kind: 'ok', text: t('fleet.wolfpack.unfrozen') })
      }
      if (res.error) {
        showAlert(t('fleet.wolfpack.unfreezeFailed', { why: res.error }))
      }
    } finally {
      setBusy(null)
    }
  }

  const activateShield = async () => {
    if (!online || busy) return
    if (!profiles.some((p) => p.name.toLowerCase() === WOLFPACK_ROAST_PROFILE)) {
      showAlert(t('fleet.wolfpack.missingBot'))
      return
    }
    setBusy('wolfpack-shield')
    try {
      const res = await activateWolfpackShield(freezeProfile)
      setShield(res.state)
      if (res.ok) {
        setShieldExpiredNote(false)
        setSquadFeedback({ kind: 'ok', text: t('fleet.wolfpack.activated') })
        if (res.storageError) {
          // Freeze succeeded but the active-until timestamp did not persist;
          // warn honestly that the 24h timer may not survive a restart.
          showAlert(t('fleet.wolfpack.storageFailed', { why: res.storageError }))
        }
      } else if (res.error !== 'shield_not_ready') {
        showAlert(t('fleet.wolfpack.failed', { why: res.error ?? 'error' }))
      }
    } finally {
      setBusy(null)
    }
  }

  const shieldActive = isWolfpackShieldActive(shield)
  const shieldHoursLeft = remainingShieldHours(shield)
  const existingNames = profiles.map((p) => p.name)
  const shieldProgressPct = `${Math.min(100, Math.round((shield.checkIns / WOLFPACK_CHECKIN_TARGET) * 100))}%` as const

  // Open a bot's ONE forever-chat (`Bot Chat`) — the exact same hand-off the
  // bot modal and the drawer roster use. Never mints a fresh session: that
  // made every Fleet "Chat" tap look like a new normal chat with extra prompts.
  const openBotConversation = useCallback((name: string) => {
    if (opening) return
    router.navigate('/(tabs)/chat')
    void openBotChat(name).catch((e) => {
      showAlert(t('bot.chat.failed', { why: e instanceof Error ? e.message : String(e) }))
    })
  }, [opening, router, t])

  const waiting = status?.queue.waiting ?? []

  const toggleCheck = (key: 'copyUserMemory' | 'copyMemory') =>
    setChecklist((c) => ({ ...c, [key]: !c[key] }))

  const openCreate = () => {
    setCreateErr('')
    setPartial(false)
    setCreating(true)
  }

  const starterValue = STARTERS.find((st) => job === t(st.jobKey))?.labelKey ?? ''
  const starterTabs = STARTERS.map((st) => ({
    key: st.labelKey,
    label: t(st.labelKey),
    icon: st.icon,
  }))

  return (
    <SafeAreaView style={s.safe} edges={[]}>
      <ScreenShell
        title={t('fleet.title')}
        showBrand
        right={
          <HeaderButton onPress={refresh} accessibilityLabel={t('fleet.refresh')} style={s.refreshBtn}>
            <Icon name="refresh" size={16} color={C.textDim} />
          </HeaderButton>
        }
      >
        {error ? (
          <View style={[s.banner, { flexDirection: dir.row }]}>
            <Icon name="circle-x" size={14} color={C.red} />
            <Txt size={11.5} color={C.red} numberOfLines={2} style={s.bannerText}>
              {`${t('fleet.offline')}: ${error}`}
            </Txt>
          </View>
        ) : null}

        {loading && online ? (
          <View style={s.spinWrap}>
            <Spinner />
          </View>
        ) : (
          <ScreenScroll contentContainerStyle={s.listContent}>
            {status ? (
              <Elev style={[s.strip, { flexDirection: dir.row }]}>
                <View style={[s.stripLeft, { flexDirection: dir.row }]}>
                  <IconTile name="activity" size="sm" />
                  <Txt
                    size={11.5}
                    weight="600"
                    color={status.fleetEnabled ? C.greenSoft : C.textDim}
                    numberOfLines={1}
                    style={s.stripText}
                  >
                    {status.fleetEnabled
                      ? t('fleet.runtime.slots', {
                        active: status.queue.active,
                        slots: status.queue.slots,
                      })
                      : t('fleet.runtime.idle')}
                  </Txt>
                </View>
                {waiting.length > 0 ? (
                  <Txt
                    size={11.5}
                    color={C.textFaint}
                    accessibilityLabel={t('fleet.waiting', {
                      n: waiting.length,
                      prios: waiting.map((w) => w.priority).join(', '),
                    })}
                  >
                    {t('fleet.runtime.waiting', { n: waiting.length })}
                  </Txt>
                ) : null}
              </Elev>
            ) : null}

            {partial ? (
              <Txt size={11.5} color={C.accent} style={s.partial}>
                {t('fleet.create.partial')}
              </Txt>
            ) : null}

            <SectionLabel
              icon="bot"
              count={profiles.length}
              action={
                <PrimaryBtn
                  small
                  onPress={openCreate}
                  disabled={!online}
                  accessibilityLabel={t('fleet.newBot')}
                >
                  <Icon name="plus" size={13} color={C.onAccent} />
                  <Txt size={12} weight="500" color={C.onAccent}>
                    {t('fleet.newBot')}
                  </Txt>
                </PrimaryBtn>
              }
            >
              {t('fleet.section.bots')}
            </SectionLabel>

            {profiles.length === 0 ? (
              <View style={s.empty}>
                <MochiMark size={56} />
                <Txt size={15} weight="700" center style={s.emptyTitle}>
                  {t('fleet.empty.title')}
                </Txt>
                <Txt size={11.5} color={C.textDim} center style={s.emptyBody}>
                  {t('fleet.empty.body')}
                </Txt>
              </View>
            ) : null}

            {profiles.map((item) => {
              const frozen = frozenSet.has(item.name)
              const chats = item.canonicalSession?.messageCount
              return (
                <View key={item.name} style={frozen ? s.cardFrozen : null}>
                  <ProjectCard
                    lead={
                      <BotAvatar
                        profile={item.name}
                        isDefault={item.isDefault}
                        size={36}
                        frozen={frozen}
                      />
                    }
                    title={
                      <View style={[s.titleRow, { flexDirection: dir.row }]}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={item.title}
                          hitSlop={4}
                          onPress={() => router.push({ pathname: '/bot', params: { name: item.name } } as never)}
                          style={s.nameHit}
                        >
                          <Txt size={14.5} weight="700" numberOfLines={1} style={s.cardName}>
                            {`@${item.title}`}
                          </Txt>
                        </Pressable>
                        {frozen ? <Tag kind="amber">{t('fleet.frozen')}</Tag> : null}
                      </View>
                    }
                    chips={
                      <>
                        {chats != null ? (
                          <DataChip icon="message-square">
                            {t('sessions.meta.messages', { n: chats })}
                          </DataChip>
                        ) : null}
                        {item.model?.default ? (
                          <DataChip icon="cpu">{item.model.default}</DataChip>
                        ) : null}
                      </>
                    }
                    subtitle={item.description || undefined}
                    foot={
                      <>
                        <Tag kind={frozen ? 'amber' : 'green'}>
                          {frozen ? t('fleet.frozen') : t('common.active')}
                        </Tag>
                        <View style={s.spacer} />
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('fleet.chat', { name: item.name })}
                          disabled={opening !== null}
                          onPress={() => { void openBotConversation(item.name) }}
                        >
                          <PillBtn
                            label={opening === item.name ? t('common.loading') : t('fleet.chat.cta')}
                            icon="message-square"
                          />
                        </Pressable>
                        {item.isDefault ? null : busy === item.name ? (
                          <View style={s.busyPill}>
                            <Spinner size="small" color={C.accentText} />
                          </View>
                        ) : (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={frozen
                              ? t('fleet.unfreeze', { name: item.name })
                              : t('fleet.freeze', { name: item.name })}
                            onPress={() => { void toggleFreeze(item) }}
                          >
                            <PillBtn
                              label={frozen ? t('fleet.unfreeze.cta') : t('fleet.freeze.cta')}
                              icon={frozen ? 'play' : 'pause'}
                            />
                          </Pressable>
                        )}
                      </>
                    }
                  />
                </View>
              )
            })}

            <View style={s.squadsSection}>
              <SectionLabel icon="users" count={STARTER_SQUADS.length}>
                {t('fleet.squads.section')}
              </SectionLabel>

              {squadFeedback ? (
                <Txt
                  size={11.5}
                  color={
                    squadFeedback.kind === 'err'
                      ? C.red
                      : squadFeedback.kind === 'warn'
                        ? C.accent
                        : C.greenSoft
                  }
                  style={s.squadFeedback}
                >
                  {squadFeedback.text}
                </Txt>
              ) : null}

              {STARTER_SQUADS.map((squad) => {
                const membership = squadMembership(squad, existingNames)
                const isBusy = busy === `squad:${squad.id}`
                return (
                  <View key={squad.id} style={s.squadCardWrap}>
                    <ProjectCard
                      lead={<IconTile name={squad.icon} size="lg" />}
                      title={t(squad.titleKey)}
                      chips={squad.bots.map((bot) => (
                        <DataChip key={bot.slug}>{`@${bot.slug}`}</DataChip>
                      ))}
                      subtitle={t(squad.subtitleKey)}
                      foot={
                        <>
                          <Tag kind={membership.complete ? 'green' : 'gray'}>
                            {membership.complete
                              ? t('fleet.squads.ready')
                              : `${membership.existing.length} / ${squad.bots.length}`}
                          </Tag>
                          <View style={s.spacer} />
                          {membership.complete ? null : isBusy ? (
                            <View style={s.busyPill}>
                              <Spinner size="small" color={C.accentText} />
                            </View>
                          ) : (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t(squad.titleKey)}
                              disabled={!online || busy !== null}
                              style={!online ? s.disabledAction : undefined}
                              onPress={() => { void createSquad(squad) }}
                            >
                              <PillBtn
                                label={
                                  membership.existing.length > 0
                                    ? t('fleet.squads.addMissing', { n: membership.missing.length })
                                    : t('fleet.squads.create')
                                }
                                icon="plus"
                              />
                            </Pressable>
                          )}
                        </>
                      }
                    />
                  </View>
                )
              })}

              <View style={s.squadCardWrap}>
                <ProjectCard
                  lead={<IconTile name="shield-check" size="lg" />}
                  title={t('fleet.wolfpack.title')}
                  chips={
                    <>
                      <DataChip icon="check">
                        {t('fleet.wolfpack.progress', {
                          done: shield.checkIns,
                          target: WOLFPACK_CHECKIN_TARGET,
                        })}
                      </DataChip>
                      {shieldActive ? (
                        <DataChip icon="clock">
                          {t('fleet.wolfpack.active', { h: shieldHoursLeft })}
                        </DataChip>
                      ) : null}
                    </>
                  }
                  subtitle={
                    shield.needsUnfreeze
                      ? t('fleet.wolfpack.needsUnfreeze')
                      : shieldActive
                        ? t('fleet.wolfpack.activated')
                        : shieldExpiredNote
                          ? t('fleet.wolfpack.expired', { target: WOLFPACK_CHECKIN_TARGET })
                          : t('fleet.wolfpack.hint', { target: WOLFPACK_CHECKIN_TARGET })
                  }
                  foot={
                    <View style={s.shieldFoot}>
                      <View style={s.progressTrack}>
                        <View
                          style={[
                            s.progressFill,
                            {
                              width: shieldProgressPct,
                              backgroundColor: shieldActive ? C.greenSoft : C.accent,
                            },
                          ]}
                        />
                      </View>
                      <View style={[s.shieldFootRow, { flexDirection: dir.row }]}>
                        <Tag kind={shieldActive ? 'green' : shield.needsUnfreeze ? 'amber' : shield.shieldReady ? 'amber' : 'gray'}>
                          {shieldActive
                            ? t('fleet.wolfpack.active', { h: shieldHoursLeft })
                            : shield.needsUnfreeze
                              ? t('fleet.wolfpack.needsUnfreezeTag')
                              : shield.shieldReady
                                ? t('fleet.wolfpack.ready')
                                : `${shield.checkIns}/${WOLFPACK_CHECKIN_TARGET}`}
                        </Tag>
                        <View style={s.spacer} />
                        {shield.needsUnfreeze ? (
                          busy === 'wolfpack-unfreeze' ? (
                            <View style={s.busyPill}>
                              <Spinner size="small" color={C.accentText} />
                            </View>
                          ) : (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t('fleet.wolfpack.unfreeze')}
                              disabled={!online || busy !== null}
                              style={!online ? s.disabledAction : undefined}
                              onPress={() => { void unfreezeRoastbot() }}
                            >
                              <PillBtn label={t('fleet.wolfpack.unfreeze')} icon="play" />
                            </Pressable>
                          )
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('fleet.wolfpack.checkin')}
                          disabled={busy !== null || shield.needsUnfreeze}
                          onPress={() => { void checkInWolfpack() }}
                        >
                          <PillBtn label={t('fleet.wolfpack.checkin')} icon="check" />
                        </Pressable>
                        {shield.shieldReady && !shieldActive && !shield.needsUnfreeze ? (
                          busy === 'wolfpack-shield' ? (
                            <View style={s.busyPill}>
                              <Spinner size="small" color={C.accentText} />
                            </View>
                          ) : (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t('fleet.wolfpack.activate')}
                              disabled={!online || busy !== null}
                              style={!online ? s.disabledAction : undefined}
                              onPress={() => { void activateShield() }}
                            >
                              <PillBtn label={t('fleet.wolfpack.activate')} icon="shield-check" />
                            </Pressable>
                          )
                        ) : null}
                      </View>
                    </View>
                  }
                />
              </View>
            </View>
          </ScreenScroll>
        )}

        <Modal visible={creating} transparent animationType="slide" onRequestClose={() => setCreating(false)}>
          <KeyboardAvoidingView style={s.sheetRoot} behavior="padding">
            <SheetBackdrop onPress={() => { if (busy !== 'create') setCreating(false) }} />
            <SheetCard style={s.sheetCard}>
              <SheetGrabber />
              <SheetHeader title={t('fleet.create.title')} />
              <ScrollView
                style={s.sheetBody}
                contentContainerStyle={s.sheetContent}
                keyboardShouldPersistTaps="handled"
              >
                <SheetTabs
                  tabs={starterTabs}
                  value={starterValue}
                  onChange={(key) => {
                    const st = STARTERS.find((x) => x.labelKey === key)
                    if (st) setJob(t(st.jobKey))
                  }}
                />

                <Field
                  value={job}
                  onChangeText={setJob}
                  placeholder={t('fleet.create.job')}
                  multiline
                  autoFocus
                  style={s.jobInput}
                  wrapStyle={s.jobInputWrap}
                />
                <Txt size={10.5} color={C.textFaint} style={s.suggested}>
                  {t('fleet.create.suggested')}:{' '}
                  <Txt size={10.5} weight="700" color={C.text}>
                    {`@${slugifyName(job) || '…'}`}
                  </Txt>
                </Txt>

                {/* BUG-139 checklist: context/skills enter as FILES (USER.md,
                    skills/), never prompt-stuffing — files persist, are
                    visible/editable in bot detail, and ride hermes' memory
                    machinery. Existing files are never overwritten. */}
                <ListGroup>
                  <Row
                    lead={<IconTile name="copy" />}
                    title={t('fleet.create.copyUser')}
                    end={
                      <Toggle
                        value={checklist.copyUserMemory}
                        onChange={() => toggleCheck('copyUserMemory')}
                        accessibilityLabel={t('fleet.create.copyUser')}
                      />
                    }
                    onPress={() => toggleCheck('copyUserMemory')}
                    accessibilityLabel={t('fleet.create.copyUser')}
                  />
                  <Row
                    lead={<IconTile name="folder" />}
                    title={t('fleet.create.copyMemory')}
                    end={
                      <Toggle
                        value={checklist.copyMemory}
                        onChange={() => toggleCheck('copyMemory')}
                        accessibilityLabel={t('fleet.create.copyMemory')}
                      />
                    }
                    onPress={() => toggleCheck('copyMemory')}
                    accessibilityLabel={t('fleet.create.copyMemory')}
                  />
                  <Row
                    lead={<IconTile name="book-open" />}
                    title={t('fleet.create.skill')}
                    end={
                      checklist.skills.length > 0
                        ? <Tag kind="accent">{String(checklist.skills.length)}</Tag>
                        : undefined
                    }
                    chevron
                    onPress={() => setSkillsOpen((v) => !v)}
                    accessibilityLabel={t('fleet.create.skill')}
                  />
                </ListGroup>

                {skillsOpen ? (
                  skillsLoaded && skillsList.length === 0 ? (
                    <Txt size={10.5} color={C.textFaint} style={s.skillsHint}>
                      {t('fleet.create.skills.empty')}
                    </Txt>
                  ) : (
                    <View style={[s.chips, { flexDirection: dir.row }]}>
                      {skillsList.map((sk) => {
                        const on = checklist.skills.includes(sk.name)
                        return (
                          <FilterChip
                            key={sk.path}
                            selected={on}
                            onPress={() =>
                              setChecklist((c) => ({
                                ...c,
                                skills: on
                                  ? c.skills.filter((n) => n !== sk.name)
                                  : [...c.skills, sk.name],
                              }))}
                          >
                            {sk.name}
                          </FilterChip>
                        )
                      })}
                    </View>
                  )
                ) : null}

                {createErr ? (
                  <Txt size={11} color={C.red} style={s.createErr}>{createErr}</Txt>
                ) : null}
              </ScrollView>

              <View style={[s.sheetActions, { flexDirection: dir.row }]}>
                <GhostBtn
                  label={t('fleet.cancel')}
                  onPress={() => setCreating(false)}
                  disabled={busy === 'create'}
                  style={s.rowBtn}
                />
                <PrimaryBtn
                  label={t('fleet.create.submit')}
                  onPress={create}
                  disabled={!job.trim() || busy === 'create'}
                  style={s.rowBtn}
                >
                  {busy === 'create' ? (
                    <Spinner size="small" color={C.onAccent} />
                  ) : (
                    <Txt size={13} weight="500" color={C.onAccent}>{t('fleet.create.submit')}</Txt>
                  )}
                </PrimaryBtn>
              </View>
            </SheetCard>
          </KeyboardAvoidingView>
        </Modal>
      </ScreenShell>
    </SafeAreaView>
  )
}

const makeS = () =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: C.bg },
    banner: {
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 14,
      paddingTop: 8,
    },
    bannerText: { flex: 1 },
    spinWrap: { marginTop: 24, alignItems: 'center' },
    refreshBtn: { width: 28, height: 28 },
    listContent: { paddingTop: 0, paddingBottom: 24 },
    strip: {
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginTop: 8,
      marginBottom: 4,
    },
    stripLeft: { alignItems: 'center', gap: 6, flexShrink: 1 },
    stripText: { flexShrink: 1 },
    partial: { marginTop: 6, marginBottom: 2 },
    empty: { alignItems: 'center', paddingHorizontal: 12, paddingTop: 32, paddingBottom: 20 },
    emptyTitle: { marginTop: 12 },
    emptyBody: { marginTop: 6, lineHeight: 17 },
    cardFrozen: { opacity: 0.68 },
    titleRow: { alignItems: 'center', gap: 6, minWidth: 0 },
    nameHit: { flexShrink: 1, minWidth: 0 },
    cardName: { flexShrink: 1 },
    spacer: { flex: 1 },
    busyPill: {
      height: 28,
      minWidth: 44,
      paddingHorizontal: 10,
      borderRadius: 7,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    squadsSection: { marginTop: 14 },
    squadFeedback: { marginTop: 4, marginBottom: 6 },
    squadCardWrap: { marginTop: 8 },
    disabledAction: { opacity: 0.45 },
    shieldFoot: { flex: 1, gap: 8 },
    shieldFootRow: { alignItems: 'center', gap: 6, flexWrap: 'wrap' },
    progressTrack: {
      height: 4,
      borderRadius: 2,
      backgroundColor: C.border,
      overflow: 'hidden',
    },
    progressFill: { height: 4, borderRadius: 2 },
    // Create sheet
    sheetRoot: { flex: 1, justifyContent: 'flex-end' },
    sheetCard: { flexShrink: 1, overflow: 'hidden' },
    sheetBody: { flexShrink: 1, minHeight: 0, marginTop: 10 },
    sheetContent: { paddingBottom: 4 },
    jobInput: { fontSize: 12, minHeight: 56 },
    jobInputWrap: { marginTop: 10, marginBottom: 5 },
    suggested: { marginBottom: 10 },
    skillsHint: { marginTop: 6, marginBottom: 2 },
    chips: { flexWrap: 'wrap', gap: 5, marginTop: 8 },
    createErr: { marginTop: 8 },
    sheetActions: { gap: 6, marginTop: 10 },
    rowBtn: { flex: 1 },
  })
