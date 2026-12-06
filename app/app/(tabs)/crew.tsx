import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Modal, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useStore } from '@nanostores/react'
import { ScreenShell } from '../../src/components/ScreenShell'
import {
  Accordion,
  Field,
  FilterChip,
  GhostBtn,
  IconTile,
  Kicker,
  ListGroup,
  NestedCard,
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
  Txt,
  type IconName,
} from '../../src/components/ui'
import { Icon } from '../../src/components/Icon'
import { C, useStyles } from '../../src/lib/theme'
import { useDir, useT } from '../../src/lib/strings'
import { rpc } from '../../src/lib/gateway'
import { isConnected } from '../../src/lib/gateway'
import { fleetProfiles, fleetStatusAtom } from '../../src/lib/fleet'

/**
 * Crew board (M9.4 + BUG-138 write slice): kanban tasks grouped by status +
 * the merged run ledger (moch.runs.timeline). The create sheet puts work on
 * the board (moch.kanban.create — assignee required, validated server-side,
 * frozen bots refused); a tapped task expands to Complete / Reassign. The
 * server pokes dispatch after each write and a 60 s heal ticker reclaims
 * stale work, so a created task runs within ~a minute worst case.
 *
 * Redesign (showcase `#crew/board` · `#crew/create`): the four columns are
 * four accordion groups — Ready, Working, Blocked, Done — each with its count,
 * tasks inside as nested cards; an open task shows Complete and the reassign
 * chips. The run timeline follows as a grouped list, and the new-task form is
 * the reference sheet (title, body, assignee chips).
 */

interface Task {
  id: string
  title: string
  assignee: string
  status: string
  body?: string
  createdAt?: number
  completedAt?: number
}

interface Run {
  source: string
  id: string
  profile: string
  title: string
  status: string
  ts: number
  error?: string
}

const COLUMNS = [
  { key: 'ready', labelKey: 'crew.col.ready' },
  { key: 'running', labelKey: 'crew.col.working' },
  { key: 'blocked', labelKey: 'crew.col.blocked' },
  { key: 'done', labelKey: 'crew.col.done' },
] as const

/** Run-ledger source glyph (the ledger rows only; a11y keeps the raw source). */
function runIcon(source: string): IconName {
  return source === 'cron'
    ? 'timer'
    : source === 'kanban'
      ? 'list'
      : source === 'delegate'
        ? 'git-branch'
        : 'activity'
}

/** Retry-safe create over a flaky phone WS (server dedupes on the key). */
function newIdempotencyKey(): string {
  return `moch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export default function Crew() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const online = useStore(isConnected)
  const roster = useStore(fleetProfiles)
  const fleetStatus = useStore(fleetStatusAtom)
  const [tasks, setTasks] = useState<Task[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [loading, setLoading] = useState(true)
  // #115: dedicated pull-to-refresh flag (was `loading`, so every RPC retry
  // spun the RefreshControl and a real pull-to-refresh fought the loader).
  const [refreshing, setRefreshing] = useState(false)
  const [err, setErr] = useState('')
  const [actionErr, setActionErr] = useState('')
  // create sheet
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [assignee, setAssignee] = useState('default')
  const [busy, setBusy] = useState(false)
  // expanded task actions
  const [expanded, setExpanded] = useState<string | null>(null)
  const [busyTask, setBusyTask] = useState<string | null>(null)
  // Which column groups are open (Ready + Working start expanded).
  const [openCols, setOpenCols] = useState<Record<string, boolean>>({
    ready: true,
    running: true,
    blocked: false,
    done: false,
  })

  const refresh = useCallback(async () => {
    if (!online) {
      // #115: a from-mount offline start must land here with the spinner
      // cleared, or the banner never renders and the screen spins forever.
      setLoading(false)
      setRefreshing(false)
      return
    }
    setErr('')
    try {
      const tasksRes = await rpc<{ tasks: Task[] }>('moch.kanban.tasks', { limit: 120 }, 15000)
      setTasks(tasksRes.tasks ?? [])
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
    try {
      const r = await rpc<{ runs: Run[] }>('moch.runs.timeline', { limit: 40 }, 15000)
      setRuns(r.runs ?? [])
    } catch {
      // timeline needs the fleet runtime armed — board alone is still useful
    }
    setLoading(false)
    setRefreshing(false)
  }, [online])

  useEffect(() => { void refresh() }, [refresh])

  const frozenSet = useMemo(
    () => new Set((fleetStatus?.profiles ?? []).filter((p) => p.frozen).map((p) => p.name)),
    [fleetStatus],
  )

  /** Assignee chips: Moch (the launch profile) + every fleet bot. */
  const assignees = useMemo(
    () => [{ name: 'default', label: t('crew.moch') },
      ...roster.map((p) => ({ name: p.name, label: p.title }))],
    [roster, t],
  )

  const assigneeLabel = (name: string) => (name === 'default' ? t('crew.moch') : name)
  const chipText = (name: string, label: string) =>
    `@${name === 'default' ? label : name}`

  const create = async () => {
    if (!title.trim() || busy) return
    setBusy(true)
    setActionErr('')
    try {
      const res = await rpc<{ task: string }>('moch.kanban.create', {
        title: title.trim(),
        body: body.trim(),
        assignee,
        idempotency_key: newIdempotencyKey(),
      }, 20000)
      setTitle('')
      setBody('')
      setCreating(false)
      void refresh()
      return res
    } catch (e) {
      setActionErr(t('crew.err', { why: e instanceof Error ? e.message : String(e) }))
    } finally {
      setBusy(false)
    }
  }

  const complete = async (task: Task) => {
    if (busyTask) return
    setBusyTask(task.id)
    setActionErr('')
    try {
      await rpc('moch.kanban.complete', {
        task_id: task.id,
        summary: t('crew.complete.summary'),
      }, 15000)
      setExpanded(null)
      void refresh()
    } catch (e) {
      setActionErr(t('crew.err', { why: e instanceof Error ? e.message : String(e) }))
    } finally {
      setBusyTask(null)
    }
  }

  const reassign = async (task: Task, to: string) => {
    if (busyTask || to === task.assignee) return
    setBusyTask(task.id)
    setActionErr('')
    try {
      await rpc('moch.kanban.assign', { task_id: task.id, assignee: to }, 15000)
      setExpanded(null)
      void refresh()
    } catch (e) {
      setActionErr(t('crew.err', { why: e instanceof Error ? e.message : String(e) }))
    } finally {
      setBusyTask(null)
    }
  }

  /** Real number of completed tasks on the board (drives the Done empty line). */
  const doneTotal = useMemo(
    () => tasks.filter((task) => task.status === 'done' || task.status === 'complete').length,
    [tasks],
  )

  const byStatus = useMemo(() => {
    const m: Record<string, Task[]> = {}
    for (const task of tasks) {
      const key = task.status === 'running' ? 'running'
        : task.status === 'blocked' ? 'blocked'
          : task.status === 'done' || task.status === 'complete' ? 'done'
            : 'ready'
      ;(m[key] ??= []).push(task)
    }
    return m
  }, [tasks])

  const runStatusLabel = (status: string) => {
    switch (status) {
      case 'done':
      case 'complete':
        return t('crew.run.done')
      case 'running':
        return t('crew.run.running')
      case 'failed':
        return t('crew.run.failed')
      case 'blocked':
        return t('crew.run.blocked')
      default:
        return status
    }
  }

  const runStatusKind = (status: string): 'green' | 'amber' | 'red' | 'gray' =>
    status === 'failed' || status === 'blocked'
      ? 'red'
      : status === 'running'
        ? 'amber'
        : status === 'done' || status === 'complete'
          ? 'green'
          : 'gray'

  return (
    <SafeAreaView style={s.safe} edges={[]}>
      <ScreenShell title={t('crew.title')} showBrand>
        {!online ? (
          <Txt size={12} color={C.amber} style={s.banner}>{t('crew.offline')}</Txt>
        ) : null}
        {err ? (
          <Txt size={12} color={C.red} style={s.banner}>
            {t('crew.loadFailed', { why: err })}
          </Txt>
        ) : null}
        {actionErr ? (
          <Txt size={12} color={C.red} style={s.banner}>{actionErr}</Txt>
        ) : null}
        {loading && online ? (
          <View style={s.spinWrap}>
            <Spinner />
          </View>
        ) : (
          <ScreenScroll
            contentContainerStyle={s.listContent}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={() => { setRefreshing(true); void refresh() }}
                tintColor={C.textDim}
              />
            }
          >
            <Txt size={10.5} color={C.textFaint} style={s.hint}>{t('crew.hint')}</Txt>

            {COLUMNS.map((col) => {
              const list = byStatus[col.key] ?? []
              const isOpen = !!openCols[col.key]
              return (
                <Accordion
                  key={col.key}
                  lead={<IconTile name="users" size="sm" />}
                  title={t(col.labelKey)}
                  count={list.length}
                  open={isOpen}
                  onToggle={() => setOpenCols((c) => ({ ...c, [col.key]: !c[col.key] }))}
                >
                  {list.length === 0 ? (
                    <Txt size={11.5} color={C.textFaint} center style={s.colEmpty}>
                      {col.key === 'done'
                        ? t('crew.col.done.empty', { n: doneTotal })
                        : t('crew.col.empty')}
                    </Txt>
                  ) : (
                    list.map((task) => {
                      const open = expanded === task.id
                      const done = task.status === 'done' || task.status === 'complete'
                      return (
                        <View key={task.id}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={task.title}
                            accessibilityState={{ expanded: open }}
                            onPress={() => setExpanded(open ? null : task.id)}
                          >
                            <NestedCard
                              lead={<IconTile name={done ? 'circle-check' : 'activity'} size="sm" />}
                              title={
                                <Txt
                                  size={12.5}
                                  weight="600"
                                  numberOfLines={open ? 6 : 2}
                                  style={done ? s.taskTitleDone : undefined}
                                >
                                  {task.title}
                                </Txt>
                              }
                              subtitle={chipText(task.assignee, assigneeLabel(task.assignee))}
                            />
                          </Pressable>
                          {open ? (
                            <View style={s.taskOpen}>
                              <View style={[s.taskActions, { flexDirection: dir.row }]}>
                                <PrimaryBtn
                                  small
                                  onPress={() => complete(task)}
                                  disabled={done || busyTask === task.id}
                                  accessibilityLabel={done ? t('crew.completed') : t('crew.complete')}
                                  style={s.completeBtn}
                                >
                                  {busyTask === task.id ? (
                                    <Spinner size="small" color={C.onAccent} />
                                  ) : (
                                    <>
                                      <Icon name="check" size={13} color={C.onAccent} />
                                      <Txt size={11.5} weight="500" color={C.onAccent}>
                                        {done ? t('crew.completed') : t('crew.complete')}
                                      </Txt>
                                    </>
                                  )}
                                </PrimaryBtn>
                                <View style={[s.assigneePills, { flexDirection: dir.row }]}>
                                  {done ? (
                                    <Tag kind="accent">
                                      {chipText(task.assignee, assigneeLabel(task.assignee))}
                                    </Tag>
                                  ) : (
                                    assignees.map((a) => {
                                      const current = a.name === task.assignee
                                      const aFrozen = frozenSet.has(a.name)
                                      const label = chipText(a.name, a.label)
                                      return (
                                        <FilterChip
                                          key={a.name}
                                          selected={current}
                                          icon="bot"
                                          accessibilityLabel={`${t('crew.assign')}: ${label}`}
                                          onPress={
                                            aFrozen || current
                                              ? undefined
                                              : () => reassign(task, a.name)
                                          }
                                        >
                                          {aFrozen ? t('crew.chip.frozen', { name: label }) : label}
                                        </FilterChip>
                                      )
                                    })
                                  )}
                                </View>
                              </View>
                              <Txt size={10} color={C.textFaint} mono ltr style={s.taskId}>
                                {`#${task.id.slice(0, 8)}`}
                              </Txt>
                            </View>
                          ) : null}
                        </View>
                      )
                    })
                  )}
                </Accordion>
              )
            })}

            <SectionLabel icon="list" count={runs.length}>
              {t('crew.runTimeline')}
            </SectionLabel>
            {runs.length === 0 ? (
              <Txt size={11.5} color={C.textFaint} center style={s.timelineEmpty}>
                {t('crew.timeline.empty')}
              </Txt>
            ) : (
              <ListGroup>
                {runs.map((run, i) => (
                  <Row
                    key={`${run.source}-${run.id}-${i}`}
                    lead={<IconTile name={runIcon(run.source)} />}
                    title={
                      <Txt size={12.5} weight="600" numberOfLines={1}>
                        {run.title || run.id}
                        {run.profile ? (
                          <Txt size={12.5} weight="700" color={C.accent}>
                            {` · @${run.profile}`}
                          </Txt>
                        ) : null}
                      </Txt>
                    }
                    end={<Tag kind={runStatusKind(run.status)}>{runStatusLabel(run.status)}</Tag>}
                  />
                ))}
              </ListGroup>
            )}

            <PrimaryBtn
              onPress={() => { setActionErr(''); setCreating(true) }}
              disabled={!online}
              style={[s.newBtn, { flexDirection: dir.row }]}
            >
              <Icon name="plus" size={16} color={C.onAccent} />
              <Txt size={13} weight="500" color={C.onAccent}>{t('crew.new')}</Txt>
            </PrimaryBtn>
          </ScreenScroll>
        )}

        <Modal visible={creating} transparent animationType="slide" onRequestClose={() => setCreating(false)}>
          <KeyboardAvoidingView style={s.sheetRoot} behavior="padding">
            <SheetBackdrop onPress={() => { if (!busy) setCreating(false) }} />
            <SheetCard style={s.sheetCard}>
              <SheetGrabber />
              <SheetHeader title={t('crew.create.title')} />
              <ScrollView
                style={s.sheetBody}
                contentContainerStyle={s.sheetContent}
                keyboardShouldPersistTaps="handled"
              >
                <Field
                  value={title}
                  onChangeText={setTitle}
                  placeholder={t('crew.create.titlePlaceholder')}
                  autoFocus
                  wrapStyle={s.fieldGap}
                />
                <Field
                  value={body}
                  onChangeText={setBody}
                  placeholder={t('crew.create.bodyPlaceholder')}
                  multiline
                  wrapStyle={s.fieldGap}
                  style={s.bodyInput}
                />
                <Kicker style={s.assignLabel}>{t('crew.new.assignee')}</Kicker>
                <View style={[s.chips, { flexDirection: dir.row }]}>
                  {assignees.map((a) => {
                    const frozen = frozenSet.has(a.name)
                    const label = chipText(a.name, a.label)
                    return (
                      <FilterChip
                        key={a.name}
                        selected={assignee === a.name}
                        icon="bot"
                        onPress={frozen ? undefined : () => setAssignee(a.name)}
                      >
                        {frozen ? t('crew.chip.frozen', { name: label }) : label}
                      </FilterChip>
                    )
                  })}
                </View>
                {actionErr ? (
                  <Txt size={11} color={C.red} style={s.createErr}>{actionErr}</Txt>
                ) : null}
              </ScrollView>

              <View style={[s.sheetActions, { flexDirection: dir.row }]}>
                <GhostBtn
                  label={t('common.cancel')}
                  onPress={() => setCreating(false)}
                  disabled={busy}
                  style={s.sheetBtn}
                />
                <PrimaryBtn
                  onPress={() => { void create() }}
                  disabled={!title.trim() || busy}
                  style={s.sheetBtn}
                >
                  {busy ? (
                    <Spinner size="small" color={C.onAccent} />
                  ) : (
                    <Txt size={13} weight="500" color={C.onAccent}>{t('crew.create.cta')}</Txt>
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
    banner: { paddingHorizontal: 14, paddingTop: 8 },
    spinWrap: { marginTop: 24, alignItems: 'center' },
    listContent: { paddingTop: 10, paddingBottom: 24 },
    hint: { lineHeight: 15, marginBottom: 2, marginHorizontal: 2 },
    colEmpty: { paddingVertical: 10 },
    taskTitleDone: { textDecorationLine: 'line-through' },
    taskOpen: { paddingHorizontal: 2, paddingBottom: 2 },
    taskActions: {
      alignItems: 'center',
      gap: 6,
      flexWrap: 'wrap',
      marginTop: 8,
    },
    assigneePills: { alignItems: 'center', flexWrap: 'wrap', gap: 4, flexShrink: 1 },
    completeBtn: { paddingVertical: 4, paddingHorizontal: 10, minHeight: 28 },
    taskId: { marginTop: 6 },
    timelineEmpty: { paddingVertical: 14 },
    newBtn: { width: '100%', marginTop: 16, gap: 6 },
    // Create sheet
    sheetRoot: { flex: 1, justifyContent: 'flex-end' },
    sheetCard: { flexShrink: 1, overflow: 'hidden' },
    sheetBody: { flexShrink: 1, minHeight: 0, marginTop: 10 },
    sheetContent: { paddingBottom: 4 },
    fieldGap: { marginBottom: 8 },
    bodyInput: { fontSize: 12, minHeight: 48 },
    assignLabel: { marginTop: 4, marginBottom: 6, marginHorizontal: 0 },
    chips: { flexWrap: 'wrap', gap: 5 },
    createErr: { marginTop: 8 },
    sheetActions: { gap: 6, marginTop: 10 },
    sheetBtn: { flex: 1 },
  })
