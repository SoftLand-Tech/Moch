import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, RefreshControl, StyleSheet, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router } from 'expo-router'
import { useStore } from '@nanostores/react'
import {
  DataChip,
  FilterChip,
  Hero,
  IconBtn,
  IconTile,
  ModelChip,
  PillBtn,
  PrimaryBtn,
  ProjectCard,
  ScreenScroll,
  SectionLabel,
  Spinner,
  Tag,
  TopBar,
  Txt,
} from '../../src/components/ui'
import { Icon } from '../../src/components/Icon'
import { ProjectDialogs, type ProjectDialogRequest } from '../../src/components/ProjectList'
import { showAlert } from '../../src/components/AlertDialog'
import type { BrandId } from '../../src/components/BrandLogo'
import { C, useStyles } from '../../src/lib/theme'
import { useDir, useT, localeAtom } from '../../src/lib/strings'
import { newChat } from '../../src/lib/chat'
import {
  GOAL_STARTERS,
  goalStarterMatchesThinker,
  goalStarterThinkerLabelKey,
  selectGoalStarter,
  type GoalStarter,
} from '../../src/lib/goalStarters'
import { loadSessions } from '../../src/lib/sessionList'
import { isConnected as isConnectedAtom, retryNow, everConnected } from '../../src/lib/gateway'
import { thinkerAtom } from '../../src/lib/thinker'
import { inboxCount } from '../../src/lib/inbox'
import { liveModel, liveProvider } from '../../src/lib/modelState'
import {
  inBootGrace,
  markFirstConnect,
  projectsAtom,
  projectsErrorAtom,
  projectsLoadingAtom,
  loadLocalOcProjects,
  refreshProjects,
  refreshProjectsWithBootGrace,
  setActiveProject,
  type ProjectRow,
} from '../../src/lib/workspace'

/** Provider slug → the committed maker logo used by `ModelChip`. */
const PROVIDER_BRANDS: Record<string, BrandId> = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'googlegemini',
  gemini: 'googlegemini',
  googlegemini: 'googlegemini',
  deepseek: 'deepseek',
  mistral: 'mistralai',
  mistralai: 'mistralai',
  meta: 'meta',
  llama: 'meta',
  qwen: 'qwen',
  alibaba: 'qwen',
  dashscope: 'qwen',
  kimi: 'kimi',
  moonshot: 'kimi',
  zai: 'glm',
  zhipu: 'glm',
  glm: 'glm',
  ollama: 'ollama',
  openrouter: 'openrouter',
  opencode: 'opencode',
  nvidia: 'nvidia',
  context7: 'context7',
  local: 'ollama',
}

/** Best-effort maker mark for a live provider slug. */
function brandForProvider(provider: string): BrandId {
  const key = provider.trim().toLowerCase()
  const direct = PROVIDER_BRANDS[key]
  if (direct) return direct
  if (key.includes('anthropic') || key.includes('claude')) return 'anthropic'
  if (key.includes('gemini') || key.includes('google')) return 'googlegemini'
  if (key.includes('deepseek')) return 'deepseek'
  if (key.includes('mistral')) return 'mistralai'
  if (key.includes('qwen')) return 'qwen'
  if (key.includes('kimi') || key.includes('moonshot')) return 'kimi'
  if (key.includes('glm') || key.includes('zai') || key.includes('zhipu')) return 'glm'
  if (key.includes('openai')) return 'openai'
  return 'openrouter'
}

/**
 * Projects — the redesigned home (`docs/redesign/SPEC-NEXT.md` §5).
 *
 * A root screen: the kit `TopBar` instead of the drawer chrome. Projects come
 * from the real `projects.tree` store in the order it returns them; the default
 * bucket (`isNoProject`) is rendered as an ordinary card with a "Default" tag.
 * The kebab and the "New project" action open `ProjectDialogs` — the drawer's
 * existing sheet/dialog host — so both surfaces share one set of actions.
 */
export default function Projects() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()

  const projects = useStore(projectsAtom)
  const loading = useStore(projectsLoadingAtom)
  const error = useStore(projectsErrorAtom)
  const thinker = useStore(thinkerAtom)
  const ocMode = thinker === 'opencode'
  const online = useStore(isConnectedAtom) || ocMode
  // Never connected yet this run: the runtime is booting behind the app.
  // OpenCode mode never waits on the Hermes gateway.
  const ever = useStore(everConnected)
  const booting = !ocMode && !ever
  const inboxN = useStore(inboxCount)
  const model = useStore(liveModel)
  const provider = useStore(liveProvider)
  const locale = useStore(localeAtom)

  const [refreshing, setRefreshing] = useState(false)
  const [startingGoal, setStartingGoal] = useState<GoalStarter['id'] | null>(null)
  // True while the first post-connect project load is quietly retrying inside
  // the boot grace window (see the [online] effect). Keeps the neutral
  // "starting" notice up instead of flashing the red retry error.
  const [bootRetrying, setBootRetrying] = useState(false)
  const [dialogRequest, setDialogRequest] = useState<ProjectDialogRequest>(null)
  const seq = useRef(0)

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try {
      if (ocMode) {
        await loadLocalOcProjects(true)
        projectsErrorAtom.set(null)
      } else {
        await refreshProjects({ force: true })
        if (isConnectedAtom.get()) await loadSessions({ force: true })
      }
    } finally {
      setRefreshing(false)
    }
  }, [ocMode])

  useEffect(() => {
    if (ocMode) {
      // OpenCode thinker: keep the locally persisted project snapshot; the
      // Hermes projects.tree RPC is unavailable because that gateway is not
      // booted, and local CRUD in workspace owns OpenCode projects.
      projectsErrorAtom.set(null)
      void loadLocalOcProjects()
      void refreshProjects()
      return
    }
    if (!online) {
      // Offline-safe: keeps the last tree; no error is surfaced from here.
      void refreshProjects()
      return
    }
    // At the first connect of this run the socket is open but the gateway's
    // request side may still be settling — a plain load here can fail once and
    // flash the red retry notice. Anchor the grace window (idempotent: a
    // mid-session reconnect never re-arms it) and load through it, keeping the
    // neutral "starting" notice up while any retries run.
    markFirstConnect()
    setBootRetrying(inBootGrace())
    void refreshProjectsWithBootGrace().finally(() => setBootRetrying(false))
  }, [online, ocMode])

  const openNewProject = useCallback(() => {
    seq.current += 1
    setDialogRequest({ kind: 'new', seq: seq.current })
  }, [])

  const openProjectMenu = useCallback((project: ProjectRow) => {
    seq.current += 1
    setDialogRequest({ kind: 'menu', project, seq: seq.current })
  }, [])

  const openProject = useCallback((project: ProjectRow) => {
    // The drawer's project selection: optimistic, then the Chats screen.
    // Personal (the isNoProject bucket) selects `null` — its tree id is the
    // server's spelling of the default bucket, and `null` is the only value
    // `projects.set_active` agrees with.
    void setActiveProject(project.isNoProject ? null : project.id)
    router.navigate('/(tabs)/sessions')
  }, [])

  const openChat = useCallback((project: ProjectRow) => {
    void setActiveProject(project.isNoProject ? null : project.id)
    router.navigate('/(tabs)/chat')
    void newChat().catch(() => {
      // The chat screen's retry banner owns the failure.
    })
  }, [])

  const openShell = useCallback((project: ProjectRow) => {
    void setActiveProject(project.isNoProject ? null : project.id)
    router.navigate('/(tabs)/terminal')
  }, [])

  /** Open a tool at /workspace: the Personal bucket, never the selection. */
  const openWorkspaceTool = useCallback((route: '/(tabs)/terminal' | '/(tabs)/browser') => {
    void setActiveProject(null)
    router.navigate(route)
  }, [])

  const openGoal = useCallback((goal: GoalStarter) => {
    if (startingGoal) return
    setStartingGoal(goal.id)
    void selectGoalStarter(goal.id, { locale, activeThinker: thinker })
      .catch((err: unknown) => {
        // The chat retry banner only owns first-message createSession
        // failures; defaultDeps imports, draft writes, and navigation
        // rejections land here. Log and tell the user instead of silently
        // swallowing a goal start that never opened.
        console.warn('[goalStarters] selectGoalStarter failed', goal.id, err)
        const why = err instanceof Error ? err.message : String(err)
        void showAlert(
          t('projects.goal.startFailed.title'),
          t('projects.goal.startFailed.body', { why }),
        )
      })
      .finally(() => {
        setStartingGoal(null)
      })
  }, [locale, startingGoal, thinker, t])

  const handleNewProject = useCallback(() => {
    void refreshProjects()
    if (isConnectedAtom.get()) void loadSessions()
  }, [])

  const hasProjects = projects.length > 0
  // Personal (the isNoProject "Home" bucket) pins first as the main project;
  // named projects follow in tree order.
  const personal = projects.find((p) => p.isNoProject) ?? null
  const rest = projects.filter((p) => !p.isNoProject)
  // Before the first tree lands (cold boot — the agent is still starting, or
  // a fresh install with no snapshot yet) Personal still exists: it is the
  // implicit default bucket. Rendering it keeps the home from being an empty
  // dead end with no way into a chat. The live tree replaces it on arrival.
  // OpenCode mode never waits for the Hermes projects.tree gateway either,
  // so always keep the implicit Personal card available there.
  const personalCard: ProjectRow | null =
    personal
      ?? (booting || ocMode
        ? { id: '__personal__', name: t('sidebar.personal'), color: null, icon: null, isNoProject: true, sessionCount: 0, primaryPath: null }
        : null)
  const showEmpty = !hasProjects && !loading && online && !error && !personalCard
  const brand = brandForProvider(provider)
  const goalRows = [GOAL_STARTERS.slice(0, 2), GOAL_STARTERS.slice(2, 4)]

  return (
    <SafeAreaView style={s.frame} edges={['top', 'bottom']}>
      <TopBar
        right={
          <View style={[s.topActions, { flexDirection: dir.row }]}>
            <IconBtn
              name="bell"
              badge={inboxN > 0}
              label={t('projects.inbox')}
              onPress={() => router.navigate('/(tabs)/inbox')}
            />
            {/* Browser + Terminal replace the old account button — there is
                no account. Both root at /workspace (the Personal bucket):
                they are not associated with any project from here. */}
            <IconBtn
              name="globe"
              label={t('sidebar.browser')}
              onPress={() => openWorkspaceTool('/(tabs)/browser')}
            />
            <IconBtn
              name="terminal"
              label={t('sidebar.terminal')}
              onPress={() => openWorkspaceTool('/(tabs)/terminal')}
            />
            <IconBtn
              name="settings"
              label={t('projects.settings')}
              onPress={() => router.navigate('/(tabs)/settings')}
            />
          </View>
        }
      />

      <ScreenScroll
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            tintColor={C.textDim}
            onRefresh={() => void refresh()}
          />
        }
      >
        <SectionLabel
          icon="folder"
          count={projects.length}
          action={
            <PrimaryBtn
              small
              onPress={openNewProject}
              accessibilityLabel={t('projects.new')}
            >
              <Icon name="plus" size={13} color={C.onAccent} />
              <Txt size={12} weight="500" color={C.onAccent}>
                {t('projects.new')}
              </Txt>
            </PrimaryBtn>
          }
        >
          {t('projects.title')}
        </SectionLabel>

        {hasProjects ? (
          <View style={[s.filters, { flexDirection: dir.row }]}>
            <FilterChip selected icon="layers" count={projects.length}>
              {t('projects.filter.all')}
            </FilterChip>
          </View>
        ) : null}

        {!online && !loading && !booting ? (
          <Pressable
            style={({ pressed }) => [s.notice, s.noticeOffline, pressed && s.pressed]}
            onPress={() => {
              void retryNow().catch(() => {})
            }}
            accessibilityRole="button"
          >
            <Txt size={12} weight="700" color={C.amber} center>
              {t('projects.offline.retry')}
            </Txt>
          </Pressable>
        ) : null}

        {/* The agent is still starting, not "offline": before the first
            connect, or — right after it — while the first project load is
            quietly retrying inside the boot grace window. Both say the same
            neutral thing instead of flashing a red retry prompt at cold open. */}
        {!loading && ((!online && booting) || bootRetrying) ? (
          <View style={s.notice}>
            <Txt size={12} weight="600" color={C.textDim} center>
              {t('setup.boot.startingAgent')}
            </Txt>
          </View>
        ) : null}

        {/* The red tap-to-retry only once the grace retries are spent — during
            the window the neutral notice above stands in for it. OpenCode
            projects are local state and never show a Hermes tree-load error. */}
        {error && online && !ocMode && !bootRetrying ? (
          <Pressable
            style={({ pressed }) => [s.notice, s.noticeError, pressed && s.pressed]}
            onPress={() => void refresh()}
            accessibilityRole="button"
          >
            <Txt size={12} weight="700" color={C.red} center>
              {t('projects.error.retry')}
            </Txt>
          </Pressable>
        ) : null}

        {loading && !hasProjects ? (
          <View style={s.loading}>
            <Spinner />
          </View>
        ) : null}

        <View style={s.goalsWrap}>
          <SectionLabel icon="target">{t('projects.goals.title')}</SectionLabel>
          <Txt size={11} color={C.textFaint} style={s.goalsNote}>
            {t('projects.goals.note')}
          </Txt>
          <View style={s.goalsGrid}>
            {goalRows.map((row, rowIdx) => (
              <View key={rowIdx} style={[s.goalsRow, { flexDirection: dir.row }]}>
                {row.map((goal) => {
                  const title = t(goal.titleKey)
                  const sub = t(goal.subtitleKey)
                  const matches = goalStarterMatchesThinker(goal, thinker)
                  const thinkerName = t(goalStarterThinkerLabelKey(goal.recommendedThinker))
                  const thinkerNote = t(
                    matches ? 'projects.goal.forThinker' : 'projects.goal.bestWith',
                    { thinker: thinkerName },
                  )
                  const busyGoal = startingGoal === goal.id
                  return (
                    <Pressable
                      key={goal.id}
                      onPress={() => openGoal(goal)}
                      disabled={startingGoal !== null}
                      accessibilityRole="button"
                      accessibilityState={{ busy: busyGoal, disabled: startingGoal !== null }}
                      accessibilityLabel={t('projects.goal.a11y', { title, sub, thinkerNote })}
                      style={({ pressed }) => [
                        s.goalCard,
                        (pressed || busyGoal) && s.cardPressed,
                      ]}
                    >
                      <View style={[s.goalHead, { flexDirection: dir.row }]}>
                        <IconTile name={goal.icon} size="sm" />
                        <Txt size={13} weight="700" numberOfLines={1} style={s.goalTitle}>
                          {title}
                        </Txt>
                      </View>
                      <Txt size={11} color={C.textDim} numberOfLines={2} style={s.goalSub}>
                        {sub}
                      </Txt>
                      <View style={[s.goalFoot, { flexDirection: dir.row }]}>
                        <Tag kind={matches ? 'gray' : 'amber'}>{thinkerNote}</Tag>
                      </View>
                    </Pressable>
                  )
                })}
              </View>
            ))}
          </View>
        </View>

        {showEmpty ? (
          <Hero title={t('projects.empty.title')} sub={[t('projects.empty.sub')]}>
            <PrimaryBtn
              label={t('projects.new')}
              onPress={openNewProject}
              style={s.emptyBtn}
            />
          </Hero>
        ) : null}

        {/* Personal (the server's "Home" / isNoProject bucket) is the main
            project: pinned FIRST, named like the drawer names it, rooted at
            /workspace, and uneditable — no kebab, no rename/archive/delete. */}
        {personalCard ? (
          <Pressable
            key={personalCard.id}
            onPress={() => openProject(personalCard)}
            accessibilityRole="button"
            accessibilityLabel={t('projects.open', { name: t('sidebar.personal') })}
            style={({ pressed }) => (pressed ? s.cardPressed : undefined)}
          >
            <ProjectCard
              lead={<IconTile name="folder-open" />}
              title={<Txt size={14.5} weight="700">{t('sidebar.personal')}</Txt>}
              chips={personal ? <DataChip icon="message-square">{personal.sessionCount}</DataChip> : undefined}
              subtitle={personalCard.primaryPath ?? '/workspace'}
              foot={
                <>
                  <View style={s.footSpacer} />
                  <PillBtn
                    label={t('projects.chat')}
                    icon="message-square"
                    onPress={() => openChat(personalCard)}
                  />
                  <PillBtn
                    label={t('sidebar.terminal')}
                    icon="terminal"
                    onPress={() => openShell(personalCard)}
                  />
                </>
              }
            />
          </Pressable>
        ) : null}

        {rest.map((project) => (
          <Pressable
            key={project.id}
            onPress={() => openProject(project)}
            accessibilityRole="button"
            accessibilityLabel={t('projects.open', { name: project.name })}
            style={({ pressed }) => (pressed ? s.cardPressed : undefined)}
          >
            <ProjectCard
              lead={<IconTile name="folder" />}
              title={
                <View style={[s.titleRow, { flexDirection: dir.row }]}>
                  <Txt size={14.5} weight="700" numberOfLines={1} style={s.titleText}>
                    {project.name}
                  </Txt>
                  {project.isNoProject ? <Tag kind="accent">{t('projects.default')}</Tag> : null}
                </View>
              }
              chips={
                <DataChip icon="message-square">{project.sessionCount}</DataChip>
              }
              menuOnPress={() => openProjectMenu(project)}
              foot={
                <>
                  {model ? (
                    <ModelChip maker={brand}>{model}</ModelChip>
                  ) : null}
                  <View style={s.footSpacer} />
                  <PillBtn
                    label={t('projects.chat')}
                    icon="message-square"
                    onPress={() => openChat(project)}
                  />
                  <PillBtn
                    label={t('projects.shell')}
                    icon="square-terminal"
                    onPress={() => openShell(project)}
                  />
                </>
              }
            />
          </Pressable>
        ))}
      </ScreenScroll>

      <ProjectDialogs
        request={dialogRequest}
        onSelect={(id) => {
          void setActiveProject(id)
        }}
        onNewProject={handleNewProject}
      />
    </SafeAreaView>
  )
}

const makeS = () =>
  StyleSheet.create({
    frame: { flex: 1, backgroundColor: C.bg },
    topActions: { alignItems: 'center', gap: 2 },
    filters: { alignItems: 'center', gap: 6, marginTop: 2, marginBottom: 10 },
    titleRow: { alignItems: 'center', gap: 6 },
    titleText: { flexShrink: 1 },
    cardPressed: { opacity: 0.85 },
    footSpacer: { flex: 1, minWidth: 6 },
    notice: {
      marginHorizontal: 6,
      marginBottom: 8,
      paddingVertical: 8,
      paddingHorizontal: 10,
      borderRadius: 8,
      borderWidth: 1,
    },
    noticeOffline: { backgroundColor: C.amberSoft, borderColor: C.amber },
    noticeError: { backgroundColor: C.redSoft, borderColor: C.red },
    pressed: { opacity: 0.85 },
    loading: { paddingVertical: 24, alignItems: 'center' },
    emptyBtn: { marginTop: 16 },
    goalsWrap: { marginBottom: 12 },
    goalsNote: { marginHorizontal: 6, marginTop: -2, marginBottom: 8 },
    goalsGrid: { gap: 8 },
    goalsRow: { gap: 8, alignItems: 'stretch' },
    goalCard: {
      flex: 1,
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 12,
      padding: 10,
      justifyContent: 'space-between',
    },
    goalHead: { alignItems: 'center', gap: 8 },
    goalTitle: { flex: 1 },
    goalSub: { marginTop: 6, lineHeight: 15 },
    goalFoot: { marginTop: 8, flexWrap: 'wrap', gap: 4 },
  })
