import React, { useEffect, useState } from 'react'
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { Icon } from './Icon'
import { GhostBtn, HeaderButton, Pill, PrimaryBtn, SheetBackdrop, SheetCard, SheetGrabber, Txt } from './ui'
import { showAlert } from './AlertDialog'
import {
  buildRecipeStepPrompt,
  buildScaleRecipePrompt,
  deleteRecipe,
  loadSavedRecipes,
  parseRecipeDraft,
  parseStepMinutes,
  saveRecipe,
  type SavedRecipe,
} from '../lib/kitchenMode'
import { speakVoiceReply, stopVoiceReply } from '../lib/voiceNoteLaundromat'
import { C, useStyles } from '../lib/theme'
import { useDir, useT, type Locale } from '../lib/strings'

export interface KitchenSheetProps {
  visible: boolean
  locale: Locale
  seedUrl?: string | null
  seedText?: string | null
  onStagePrompt: (prompt: string) => void
  onClose: () => void
}

function formatCountdown(secs: number): string {
  const s = Math.max(0, Math.floor(secs))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

/**
 * Hands-Free Pocket Kitchen & Family Desk.
 * Stores recipes strictly on-device in AsyncStorage (no cloud). Provides
 * step-by-step reading with locale-aware TTS, optional auto-read when stepping,
 * and an honest best-effort countdown timer warning users to rely on the
 * native Clock app for background alarms.
 */
export function KitchenSheet({
  visible,
  locale,
  seedUrl,
  seedText,
  onStagePrompt,
  onClose,
}: KitchenSheetProps) {
  const s = useStyles(makeS)
  const dir = useDir()
  const t = useT()

  const [tab, setTab] = useState<'cook' | 'saved'>('saved')
  const [recipes, setRecipes] = useState<SavedRecipe[]>([])
  const [active, setActive] = useState<SavedRecipe | null>(null)
  const [stepIdx, setStepIdx] = useState(0)
  const [targetServings, setTargetServings] = useState(4)
  const [autoRead, setAutoRead] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [showIngredients, setShowIngredients] = useState(false)

  // Save/extract form state
  const [draftTitle, setDraftTitle] = useState('')
  const [draftBody, setDraftBody] = useState('')

  // Best-effort foreground step timer
  const [timerSecs, setTimerSecs] = useState<number | null>(null)
  const [timerRunning, setTimerRunning] = useState(false)

  useEffect(() => {
    if (!visible) {
      setTimerRunning(false)
      void stopVoiceReply()
      setSpeaking(false)
      return
    }
    let alive = true
    void loadSavedRecipes().then((list) => {
      if (!alive) return
      setRecipes(list)
      if (!active && list.length > 0 && !seedUrl && !seedText) {
        setActive(list[0])
        setTargetServings(list[0].servings ?? 4)
        setStepIdx(0)
        setTab('cook')
      }
    })
    if (seedUrl || seedText) {
      setTab('saved')
      setDraftBody((seedText || seedUrl || '').trim())
    }
    return () => { alive = false }
    // Refresh on open or new seed only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, seedUrl, seedText])

  useEffect(() => {
    if (!timerRunning || timerSecs === null) return
    if (timerSecs <= 0) {
      setTimerRunning(false)
      return
    }
    const id = setInterval(() => {
      setTimerSecs((cur) => {
        if (cur === null || cur <= 1) {
          setTimerRunning(false)
          return 0
        }
        return cur - 1
      })
    }, 1000)
    return () => clearInterval(id)
  }, [timerRunning, timerSecs])

  const currentStep = active?.steps[stepIdx] ?? ''
  const suggestedMins = currentStep ? parseStepMinutes(currentStep) : null

  const resetTimer = () => {
    setTimerRunning(false)
    setTimerSecs(null)
  }

  const readText = async (line: string) => {
    if (!line.trim()) return
    setSpeaking(true)
    try {
      const mode = await speakVoiceReply(line, { locale })
      if (mode === 'none') setSpeaking(false)
    } catch {
      setSpeaking(false)
    }
  }

  const stopReading = async () => {
    await stopVoiceReply()
    setSpeaking(false)
  }

  const goStep = (nextIdx: number) => {
    if (!active || !active.steps.length) return
    const clamped = Math.max(0, Math.min(active.steps.length - 1, nextIdx))
    setStepIdx(clamped)
    resetTimer()
    const line = active.steps[clamped]
    if (autoRead && line) {
      void readText(line)
    }
  }

  const handleSaveOffline = async () => {
    const body = draftBody.trim()
    if (!body) return
    const parsed = parseRecipeDraft(body, {
      title: draftTitle.trim() || undefined,
      sourceUrl: seedUrl || undefined,
      servings: targetServings,
      locale,
    })
    const nextList = await saveRecipe(parsed)
    setRecipes(nextList)
    const created = nextList[0] ?? null
    setActive(created)
    setStepIdx(0)
    setTargetServings(created?.servings ?? 4)
    setDraftTitle('')
    setDraftBody('')
    resetTimer()
    setTab('cook')
    void showAlert(
      t('chat.kitchen.savedAlertTitle'),
      t('chat.kitchen.savedAlertBody', { title: parsed.title }),
      [{ text: t('chat.alert.ok') }],
    )
  }

  const handleExtractInChat = () => {
    const raw = draftBody.trim()
    const prompt = buildRecipeStepPrompt({
      url: seedUrl && !raw ? seedUrl : undefined,
      text: raw || seedText || seedUrl || undefined,
      servings: targetServings,
      locale,
    })
    onStagePrompt(prompt)
    onClose()
  }

  const handleDelete = async (id: string) => {
    const nextList = await deleteRecipe(id)
    setRecipes(nextList)
    if (active?.id === id) {
      setActive(nextList[0] ?? null)
      setStepIdx(0)
      resetTimer()
    }
  }

  const rtlText = { textAlign: dir.textAlign, writingDirection: dir.writingDirection } as const

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      {/* BUG-133: RNKC KeyboardAvoidingView behavior="padding" as full-screen Modal root. */}
      <KeyboardAvoidingView behavior="padding" style={s.modalRoot}>
        <SheetBackdrop onPress={onClose} />
        <SheetCard style={s.card}>
          <SheetGrabber />
          <View style={[s.head, { flexDirection: dir.row }]}>
            <View style={s.headText}>
              <Txt size={15} weight="700">{t('chat.kitchen.title')}</Txt>
              <Txt size={11} color={C.textFaint}>{t('chat.kitchen.onPhoneNote')}</Txt>
            </View>
            <HeaderButton onPress={onClose} accessibilityLabel={t('chat.kitchen.closeA11y')}>
              <Icon name="x" size={15} color={C.textDim} />
            </HeaderButton>
          </View>

          <View style={[s.tabs, { flexDirection: dir.row }]}>
            <Pressable
              onPress={() => setTab('cook')}
              accessibilityRole="button"
              accessibilityState={{ selected: tab === 'cook' }}
              style={[s.tabBtn, tab === 'cook' && s.tabBtnOn]}
            >
              <Txt size={12.5} weight="600" color={tab === 'cook' ? C.accentText : C.textDim} center>
                {t('chat.kitchen.tabCook')}
              </Txt>
            </Pressable>
            <Pressable
              onPress={() => setTab('saved')}
              accessibilityRole="button"
              accessibilityState={{ selected: tab === 'saved' }}
              style={[s.tabBtn, tab === 'saved' && s.tabBtnOn]}
            >
              <Txt size={12.5} weight="600" color={tab === 'saved' ? C.accentText : C.textDim} center>
                {t('chat.kitchen.tabSaved')} ({recipes.length})
              </Txt>
            </Pressable>
          </View>

          <ScrollView
            style={s.scroll}
            contentContainerStyle={s.scrollBody}
            keyboardShouldPersistTaps="handled"
          >
            {tab === 'cook' ? (
              active ? (
                <>
                  <Txt size={15} weight="700">{active.title}</Txt>

                  <View style={[s.scaleRow, { flexDirection: dir.row }]}>
                    <View style={[s.stepper, { flexDirection: dir.row }]}>
                      <HeaderButton
                        onPress={() => setTargetServings((n) => Math.max(1, n - 1))}
                        accessibilityLabel="-"
                        style={s.stepMiniBtn}
                      >
                        <Txt size={14} weight="700">-</Txt>
                      </HeaderButton>
                      <Txt size={12} weight="600" color={C.textDim}>
                        {t('chat.kitchen.servings', { n: targetServings })}
                      </Txt>
                      <HeaderButton
                        onPress={() => setTargetServings((n) => Math.min(24, n + 1))}
                        accessibilityLabel="+"
                        style={s.stepMiniBtn}
                      >
                        <Txt size={14} weight="700">+</Txt>
                      </HeaderButton>
                    </View>
                    <GhostBtn
                      small
                      label={t('chat.kitchen.scaleInChat')}
                      onPress={() => {
                        onStagePrompt(buildScaleRecipePrompt(active, targetServings))
                        onClose()
                      }}
                    />
                  </View>

                  <View style={s.stepCard}>
                    <View style={[s.stepMeta, { flexDirection: dir.row }]}>
                      <Pill kind="accent">
                        {t('chat.kitchen.stepOf', { cur: stepIdx + 1, total: Math.max(1, active.steps.length) })}
                      </Pill>
                      <Pressable
                        onPress={() => setAutoRead((v) => !v)}
                        accessibilityRole="button"
                        accessibilityState={{ checked: autoRead }}
                        style={({ pressed }) => [s.autoReadBtn, { flexDirection: dir.row }, autoRead && s.autoReadOn, pressed && s.pressed]}
                      >
                        <Icon name="headphones" size={12} color={autoRead ? C.accentText : C.textDim} />
                        <Txt size={11} weight="600" color={autoRead ? C.accentText : C.textDim}>
                          {autoRead ? t('chat.kitchen.autoReadOn') : t('chat.kitchen.autoReadOff')}
                        </Txt>
                      </Pressable>
                    </View>

                    <Text style={[s.stepText, rtlText]} selectable>
                      {currentStep}
                    </Text>

                    <View style={[s.stepActions, { flexDirection: dir.row }]}>
                      <GhostBtn
                        small
                        label={t('chat.kitchen.prev')}
                        disabled={stepIdx <= 0}
                        onPress={() => goStep(stepIdx - 1)}
                        style={s.flexBtn}
                      />
                      <PrimaryBtn
                        small
                        label={speaking ? t('chat.kitchen.stopRead') : t('chat.kitchen.readStep')}
                        onPress={() => {
                          if (speaking) void stopReading()
                          else void readText(currentStep)
                        }}
                        style={s.flexBtn}
                      />
                      <GhostBtn
                        small
                        label={t('chat.kitchen.next')}
                        disabled={stepIdx >= active.steps.length - 1}
                        onPress={() => goStep(stepIdx + 1)}
                        style={s.flexBtn}
                      />
                    </View>
                  </View>

                  {suggestedMins ? (
                    <View style={s.timerBox}>
                      <View style={[s.timerRow, { flexDirection: dir.row }]}>
                        <Icon name="timer" size={15} color={C.amber} />
                        <Txt size={14} weight="700" mono ltr color={timerSecs === 0 ? C.greenSoft : C.text}>
                          {timerSecs === null
                            ? `${suggestedMins}:00`
                            : timerSecs === 0
                              ? t('chat.kitchen.timerDone')
                              : formatCountdown(timerSecs)}
                        </Txt>
                        <View style={[s.timerBtns, { flexDirection: dir.row }]}>
                          <GhostBtn
                            small
                            label={timerRunning ? t('chat.kitchen.timerPause') : t('chat.kitchen.timerStart', { m: suggestedMins })}
                            onPress={() => {
                              if (timerRunning) {
                                setTimerRunning(false)
                              } else {
                                if (timerSecs === null || timerSecs === 0) {
                                  setTimerSecs(suggestedMins * 60)
                                }
                                setTimerRunning(true)
                              }
                            }}
                          />
                          {timerSecs !== null ? (
                            <GhostBtn small label={t('chat.kitchen.timerReset')} onPress={resetTimer} />
                          ) : null}
                        </View>
                      </View>
                    </View>
                  ) : null}

                  <View style={[s.warnRow, { flexDirection: dir.row }]}>
                    <Icon name="triangle-alert" size={13} color={C.amber} />
                    <Txt size={11} color={C.textDim} style={s.warnText}>
                      {t('chat.kitchen.timerWarning')}
                    </Txt>
                  </View>

                  {active.ingredients.length > 0 ? (
                    <View style={s.ingBox}>
                      <Pressable
                        onPress={() => setShowIngredients((v) => !v)}
                        accessibilityRole="button"
                        style={[s.ingHead, { flexDirection: dir.row }]}
                      >
                        <Txt size={12.5} weight="700">
                          {t('chat.kitchen.ingredients')} ({active.ingredients.length})
                        </Txt>
                        <Icon
                          name={showIngredients ? 'chevron-up' : 'chevron-down'}
                          size={14}
                          color={C.textFaint}
                        />
                      </Pressable>
                      {showIngredients ? (
                        <View style={s.ingList}>
                          {active.ingredients.map((item, idx) => (
                            <Text key={`${idx}-${item}`} style={[s.ingItem, rtlText]}>
                              - {item}
                            </Text>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </>
              ) : (
                <Txt size={12.5} color={C.textDim} style={s.emptyNote}>
                  {t('chat.kitchen.emptyCook')}
                </Txt>
              )
            ) : (
              <>
                <View style={s.form}>
                  <TextInput
                    style={[s.input, rtlText]}
                    value={draftTitle}
                    onChangeText={setDraftTitle}
                    placeholder={t('chat.kitchen.formTitlePlaceholder')}
                    placeholderTextColor={C.textFaint}
                    accessibilityLabel={t('chat.kitchen.formTitleA11y')}
                  />
                  <TextInput
                    style={[s.input, s.bodyInput, rtlText]}
                    value={draftBody}
                    onChangeText={setDraftBody}
                    multiline
                    placeholder={t('chat.kitchen.formBodyPlaceholder')}
                    placeholderTextColor={C.textFaint}
                    accessibilityLabel={t('chat.kitchen.formBodyA11y')}
                  />
                  <View style={[s.formActions, { flexDirection: dir.row }]}>
                    <GhostBtn
                      label={t('chat.kitchen.extractInChat')}
                      onPress={handleExtractInChat}
                      disabled={!draftBody.trim() && !seedUrl && !seedText}
                      style={s.flexBtn}
                    />
                    <PrimaryBtn
                      label={t('chat.kitchen.saveOffline')}
                      onPress={() => { void handleSaveOffline() }}
                      disabled={!draftBody.trim()}
                      style={s.flexBtn}
                    />
                  </View>
                </View>

                {recipes.length === 0 ? (
                  <Txt size={12} color={C.textFaint} style={s.emptyNote}>
                    {t('chat.kitchen.emptySaved')}
                  </Txt>
                ) : (
                  recipes.map((rcp) => (
                    <View key={rcp.id} style={[s.savedRow, { flexDirection: dir.row }]}>
                      <Pressable
                        onPress={() => {
                          setActive(rcp)
                          setTargetServings(rcp.servings ?? 4)
                          setStepIdx(0)
                          resetTimer()
                          setTab('cook')
                        }}
                        accessibilityRole="button"
                        style={({ pressed }) => [s.savedMain, pressed && s.pressed]}
                      >
                        <Txt size={13.5} weight="600" numberOfLines={1}>{rcp.title}</Txt>
                        <Txt size={11} color={C.textFaint} numberOfLines={1}>
                          {t('chat.kitchen.stepOf', { cur: rcp.steps.length, total: rcp.steps.length })}
                        </Txt>
                      </Pressable>
                      <HeaderButton
                        onPress={() => { void handleDelete(rcp.id) }}
                        accessibilityLabel={t('chat.kitchen.deleteA11y', { title: rcp.title })}
                        style={s.delBtn}
                      >
                        <Icon name="trash-2" size={14} color={C.textFaint} />
                      </HeaderButton>
                    </View>
                  ))
                )}
              </>
            )}
          </ScrollView>
        </SheetCard>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const makeS = () => StyleSheet.create({
  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  card: { maxHeight: '88%', paddingBottom: 22 },
  head: { alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 6, marginBottom: 10 },
  headText: { flex: 1, gap: 2 },
  tabs: {
    gap: 6,
    backgroundColor: C.bgWell,
    borderRadius: 10,
    padding: 3,
    borderWidth: 1,
    borderColor: C.border,
    marginBottom: 10,
  },
  tabBtn: { flex: 1, paddingVertical: 7, borderRadius: 8 },
  tabBtnOn: { backgroundColor: C.bgElev, borderWidth: 1, borderColor: C.borderStrong },
  scroll: { flexGrow: 0 },
  scrollBody: { gap: 10, paddingBottom: 6 },
  scaleRow: { alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
  stepper: { alignItems: 'center', gap: 8 },
  stepMiniBtn: { width: 30, height: 30, borderRadius: 15 },
  stepCard: {
    backgroundColor: C.bgCard,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 14,
    padding: 12,
    gap: 10,
  },
  stepMeta: { alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  autoReadBtn: {
    alignItems: 'center',
    gap: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.border,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  autoReadOn: { borderColor: C.accentLine, backgroundColor: C.accentSoft },
  stepText: { color: C.text, fontSize: 16, lineHeight: 24, fontWeight: '500' },
  stepActions: { gap: 8 },
  flexBtn: { flex: 1 },
  timerBox: {
    backgroundColor: C.bgCard,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  timerRow: { alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  timerBtns: { gap: 6, marginStart: 'auto' },
  warnRow: {
    alignItems: 'flex-start',
    gap: 6,
    backgroundColor: C.amberSoft,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  warnText: { flex: 1, lineHeight: 16 },
  ingBox: {
    backgroundColor: C.bgCard,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  ingHead: { alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  ingList: { marginTop: 8, gap: 4 },
  ingItem: { color: C.textDim, fontSize: 12.5, lineHeight: 18 },
  emptyNote: { lineHeight: 18, paddingVertical: 8 },
  form: { gap: 8 },
  input: {
    backgroundColor: C.bgWell,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 9,
    color: C.text,
    fontSize: 13,
    minHeight: 40,
  },
  bodyInput: { minHeight: 88, maxHeight: 160, textAlignVertical: 'top' },
  formActions: { gap: 8 },
  savedRow: {
    alignItems: 'center',
    gap: 8,
    backgroundColor: C.bgCard,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 12,
    paddingHorizontal: 11,
    paddingVertical: 9,
  },
  savedMain: { flex: 1, gap: 2 },
  delBtn: { width: 32, height: 32, borderRadius: 16 },
  pressed: { opacity: 0.65 },
})
