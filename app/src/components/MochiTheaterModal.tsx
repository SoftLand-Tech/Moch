import React, { useMemo, useState } from 'react'
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { Icon } from './Icon'
import { MochiStage } from './Mascot'
import { MochiMark } from './MochiMark'
import { MOCHI_STATES, MOCHI_STATE_NAMES, type MochiStateName } from './mochi/mochiStates.gen'
import {
  HeaderButton,
  SheetBackdrop,
  SheetCard,
  SheetGrabber,
  SheetHeader,
  Tag,
  Txt,
} from './ui'
import { useReduceMotion } from './useReduceMotion'
import { C, useStyles } from '../lib/theme'
import { useDir, useT } from '../lib/strings'

type MoodCategory = 'all' | 'reactions' | 'work' | 'rest' | 'status'

const CATEGORIES: readonly MoodCategory[] = ['all', 'reactions', 'work', 'rest', 'status']

const MOOD_CATEGORY: Record<MochiStateName, Exclude<MoodCategory, 'all'>> = {
  mochi: 'rest',
  'mochi-getting-sleepy': 'rest',
  'mochi-low-battery': 'rest',
  'mochi-sleeping': 'rest',
  'mochi-waking-up': 'rest',
  'mochi-apologetic': 'reactions',
  'mochi-celebration': 'reactions',
  'mochi-confused': 'reactions',
  'mochi-excited': 'reactions',
  'mochi-greeting': 'reactions',
  'mochi-head-pat': 'reactions',
  'mochi-head-pat-release': 'reactions',
  'mochi-idea': 'reactions',
  'mochi-shy': 'reactions',
  'mochi-success': 'reactions',
  'mochi-thank-you': 'reactions',
  'mochi-wink': 'reactions',
  'mochi-deep-thinking': 'work',
  'mochi-listening': 'work',
  'mochi-reading': 'work',
  'mochi-speaking': 'work',
  'mochi-terminal': 'work',
  'mochi-thinking': 'work',
  'mochi-typing': 'work',
  'mochi-waiting': 'work',
  'mochi-working': 'work',
  'mochi-approval': 'status',
  'mochi-connecting': 'status',
  'mochi-error': 'status',
  'mochi-notification': 'status',
  'mochi-offline': 'status',
  'mochi-task-received': 'status',
  'mochi-waiting-user': 'status',
}

const SLEEPY_MOODS = new Set<MochiStateName>([
  'mochi-sleeping',
  'mochi-getting-sleepy',
  'mochi-low-battery',
  'mochi-offline',
])

const SECRET_COMBO_MOODS = new Set<MochiStateName>(['mochi-excited', 'mochi-wink'])

const CATEGORY_KEY: Record<MoodCategory, string> = {
  all: 'settings.theater.cat.all',
  reactions: 'settings.theater.cat.reactions',
  work: 'settings.theater.cat.work',
  rest: 'settings.theater.cat.rest',
  status: 'settings.theater.cat.status',
}

/**
 * Mochi mood-browser sheet: lets users preview every state in the bundled
 * single-document mascot rig. Honors OS reduce-motion (no slide animation,
 * static MochiMark preview) and never triggers haptics.
 */
export function MochiTheaterModal({
  visible,
  onClose,
}: {
  visible: boolean
  onClose: () => void
}) {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const reduceMotion = useReduceMotion()
  const [category, setCategory] = useState<MoodCategory>('all')
  const [selected, setSelected] = useState<MochiStateName>('mochi-wink')

  const moods = useMemo(
    () =>
      category === 'all'
        ? MOCHI_STATE_NAMES
        : MOCHI_STATE_NAMES.filter((name) => MOOD_CATEGORY[name] === category),
    [category],
  )

  const selectedLabel = moodLabel(selected, t)
  const loopSec = MOCHI_STATES[selected].loopSec
  const isSecretCombo = SECRET_COMBO_MOODS.has(selected)
  const sleepyFallback = SLEEPY_MOODS.has(selected)

  return (
    <Modal
      visible={visible}
      transparent
      animationType={reduceMotion ? 'none' : 'slide'}
      onRequestClose={onClose}
    >
      <View style={s.root}>
        <SheetBackdrop onPress={onClose} />
        <SheetCard style={s.card}>
          <SheetGrabber />
          <View style={[s.head, { flexDirection: dir.row }]}>
            <View style={s.headBody}>
              <SheetHeader title={t('settings.theater.title')} />
            </View>
            <HeaderButton onPress={onClose} accessibilityLabel={t('common.close')}>
              <Icon name="x" size={14} color={C.textDim} />
            </HeaderButton>
          </View>
          <Txt size={11.5} color={C.textDim} style={[s.hint, { textAlign: dir.textAlign }]}>
            {t('settings.theater.hint')}
          </Txt>

          <View style={s.stageBox}>
            {visible && !reduceMotion ? (
              <MochiStage state={selected} size={148} marginBottom={0} />
            ) : (
              <MochiMark size={92} mood={sleepyFallback ? 'sleepy' : 'happy'} />
            )}
            <View style={[s.metaRow, { flexDirection: dir.row }]}>
              <Txt size={14} weight="700" color={C.text}>
                {selectedLabel}
              </Txt>
              {isSecretCombo ? <Tag kind="accent">{t('settings.theater.secretCombo')}</Tag> : null}
            </View>
            <Txt size={11} color={C.textFaint} mono>
              {t('settings.theater.loopSec', { sec: loopSec })}
            </Txt>
            {reduceMotion ? (
              <Txt size={10.5} color={C.textDim} center style={s.reducedNote}>
                {t('settings.theater.reducedMotion')}
              </Txt>
            ) : null}
          </View>

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={[s.catRow, { flexDirection: dir.row }]}
          >
            {CATEGORIES.map((cat) => {
              const active = cat === category
              return (
                <Pressable
                  key={cat}
                  onPress={() => setCategory(cat)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  style={({ pressed }) => [
                    s.catChip,
                    active && s.catChipOn,
                    pressed && s.pressed,
                  ]}
                >
                  <Txt
                    size={11.5}
                    weight={active ? '700' : '500'}
                    color={active ? C.onAccent : C.textDim}
                  >
                    {t(CATEGORY_KEY[cat])}
                  </Txt>
                </Pressable>
              )
            })}
          </ScrollView>

          <ScrollView
            style={s.gridScroll}
            contentContainerStyle={[s.grid, { flexDirection: dir.row }]}
            showsVerticalScrollIndicator={false}
          >
            {moods.map((name) => {
              const active = name === selected
              return (
                <Pressable
                  key={name}
                  onPress={() => setSelected(name)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={moodLabel(name, t)}
                  style={({ pressed }) => [
                    s.moodChip,
                    active && s.moodChipOn,
                    pressed && s.pressed,
                  ]}
                >
                  <Txt
                    size={12}
                    weight={active ? '700' : '500'}
                    color={active ? C.accentText : C.text}
                    numberOfLines={1}
                  >
                    {moodLabel(name, t)}
                  </Txt>
                </Pressable>
              )
            })}
          </ScrollView>
        </SheetCard>
      </View>
    </Modal>
  )
}

function moodLabel(name: MochiStateName, t: (key: string) => string): string {
  switch (name) {
    case 'mochi':
      return t('settings.mood.idle')
    case 'mochi-apologetic':
      return t('settings.mood.apologetic')
    case 'mochi-approval':
      return t('settings.mood.approval')
    case 'mochi-celebration':
      return t('settings.mood.celebration')
    case 'mochi-confused':
      return t('settings.mood.confused')
    case 'mochi-connecting':
      return t('settings.mood.connecting')
    case 'mochi-deep-thinking':
      return t('settings.mood.deepThinking')
    case 'mochi-error':
      return t('settings.mood.error')
    case 'mochi-excited':
      return t('settings.mood.excited')
    case 'mochi-getting-sleepy':
      return t('settings.mood.gettingSleepy')
    case 'mochi-greeting':
      return t('settings.mood.greeting')
    case 'mochi-head-pat':
      return t('settings.mood.headPat')
    case 'mochi-head-pat-release':
      return t('settings.mood.headPatRelease')
    case 'mochi-idea':
      return t('settings.mood.idea')
    case 'mochi-listening':
      return t('settings.mood.listening')
    case 'mochi-low-battery':
      return t('settings.mood.lowBattery')
    case 'mochi-notification':
      return t('settings.mood.notification')
    case 'mochi-offline':
      return t('settings.mood.offline')
    case 'mochi-reading':
      return t('settings.mood.reading')
    case 'mochi-shy':
      return t('settings.mood.shy')
    case 'mochi-sleeping':
      return t('settings.mood.sleeping')
    case 'mochi-speaking':
      return t('settings.mood.speaking')
    case 'mochi-success':
      return t('settings.mood.success')
    case 'mochi-task-received':
      return t('settings.mood.taskReceived')
    case 'mochi-terminal':
      return t('settings.mood.terminal')
    case 'mochi-thank-you':
      return t('settings.mood.thankYou')
    case 'mochi-thinking':
      return t('settings.mood.thinking')
    case 'mochi-typing':
      return t('settings.mood.typing')
    case 'mochi-waiting':
      return t('settings.mood.waiting')
    case 'mochi-waiting-user':
      return t('settings.mood.waitingUser')
    case 'mochi-waking-up':
      return t('settings.mood.wakingUp')
    case 'mochi-wink':
      return t('settings.mood.wink')
    case 'mochi-working':
      return t('settings.mood.working')
  }
}

const makeS = () => StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  card: { paddingBottom: 24, maxHeight: '86%' },
  head: { alignItems: 'flex-start', gap: 8, marginBottom: 4 },
  headBody: { flex: 1, minWidth: 0 },
  hint: { lineHeight: 16, marginBottom: 12 },
  pressed: { opacity: 0.72 },
  stageBox: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: C.bgWell,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: C.borderSoft,
    paddingVertical: 14,
    paddingHorizontal: 12,
    marginBottom: 12,
    gap: 6,
  },
  metaRow: { alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' },
  reducedNote: { marginTop: 2, lineHeight: 15 },
  catRow: { gap: 6, paddingBottom: 10 },
  catChip: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: 99,
    borderWidth: 1,
    borderColor: C.border,
    backgroundColor: C.bgElev,
    alignItems: 'center',
    justifyContent: 'center',
  },
  catChipOn: { backgroundColor: C.accent, borderColor: C.accent },
  gridScroll: { maxHeight: 240 },
  grid: { flexWrap: 'wrap', gap: 8, paddingBottom: 4 },
  moodChip: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: C.border,
    backgroundColor: C.bgElev,
    alignItems: 'center',
    justifyContent: 'center',
  },
  moodChipOn: {
    borderColor: C.accent,
    backgroundColor: C.accentSoft,
  },
})
