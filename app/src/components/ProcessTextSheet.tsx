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
import * as Clipboard from 'expo-clipboard'
import { Icon } from './Icon'
import { GhostBtn, HeaderButton, PrimaryBtn, SheetBackdrop, SheetCard, SheetGrabber, Tag, Txt } from './ui'
import { showAlert } from './AlertDialog'
import { replaceProcessText } from '../lib/shareIn'
import { C, useStyles } from '../lib/theme'
import { useDir, useT, type Locale } from '../lib/strings'

export interface ProcessTextSheetProps {
  visible: boolean
  text: string
  readOnly: boolean
  locale: Locale
  lastAssistantText?: string
  onStagePrompt: (prompt: string) => void
  onClose: () => void
}

type ActionKind = 'translate' | 'summarize' | 'reply' | 'rewrite'

const TARGET_LANG_NAME: Record<Locale, string> = {
  en: 'English',
  ar: 'Arabic',
  zh: 'Chinese',
  fr: 'French',
}

function buildActionPrompt(kind: ActionKind, text: string, locale: Locale, custom: string): string {
  const note = custom.trim()
  const extra = note ? `\n\nExtra instruction: ${note}` : ''
  switch (kind) {
    case 'translate':
      return `Translate this into ${TARGET_LANG_NAME[locale]} and keep the tone natural:${extra}\n\n${text}`
    case 'summarize':
      return `Summarize the key points concisely:${extra}\n\n${text}`
    case 'reply':
      return `Draft a concise, natural reply to this message:${extra}\n\n${text}`
    case 'rewrite':
      return `Rewrite this clearly and concisely while preserving its meaning:${extra}\n\n${text}`
  }
}

/**
 * Highlight-to-Moch sheet for Android ACTION_PROCESS_TEXT.
 * Never auto-sends: chips stage a clean prompt in the composer draft so the
 * user can review and tap Send. Replace-in-place is offered only when the
 * caller explicitly marked EXTRA_PROCESS_TEXT_READONLY as false, and falls
 * back honestly to clipboard copy if the OS/singleTask launch refuses setResult.
 */
export function ProcessTextSheet({
  visible,
  text,
  readOnly,
  locale,
  lastAssistantText,
  onStagePrompt,
  onClose,
}: ProcessTextSheetProps) {
  const s = useStyles(makeS)
  const dir = useDir()
  const t = useT()
  const [customNote, setCustomNote] = useState('')
  const [replacement, setReplacement] = useState(text)
  const [replacing, setReplacing] = useState(false)

  useEffect(() => {
    if (visible) {
      setCustomNote('')
      setReplacement(text)
      setReplacing(false)
    }
  }, [visible, text])

  const rtlText = { textAlign: dir.textAlign, writingDirection: dir.writingDirection } as const

  const stage = (kind: ActionKind) => {
    const prompt = buildActionPrompt(kind, text, locale, customNote)
    onStagePrompt(prompt)
    onClose()
  }

  const stageRaw = () => {
    const note = customNote.trim()
    onStagePrompt(note ? `${note}\n\n${text}` : text)
    onClose()
  }

  const handleReplace = async () => {
    const candidate = replacement.trim()
    if (!candidate || readOnly || replacing) return
    setReplacing(true)
    try {
      const ok = await replaceProcessText(candidate)
      if (ok) {
        onClose()
        return
      }
      // In-place replace refused by the source app / OS — fall back to the
      // clipboard, but only claim "Copied" if the write actually succeeded.
      try {
        await Clipboard.setStringAsync(candidate)
      } catch {
        void showAlert(
          t('chat.processText.clipboardFailedTitle'),
          t('chat.processText.clipboardFailedBody'),
          [{ text: t('chat.alert.ok') }],
        )
        return
      }
      void showAlert(
        t('chat.processText.copiedFallbackTitle'),
        t('chat.processText.copiedFallbackBody'),
        [{ text: t('chat.alert.ok') }],
      )
      onClose()
    } finally {
      setReplacing(false)
    }
  }

  const actions: Array<{ kind: ActionKind; icon: string; label: string }> = [
    { kind: 'translate', icon: 'languages', label: t('chat.processText.translate') },
    { kind: 'summarize', icon: 'file-text', label: t('chat.processText.summarize') },
    { kind: 'reply', icon: 'message-square', label: t('chat.processText.reply') },
    { kind: 'rewrite', icon: 'pencil', label: t('chat.processText.rewrite') },
  ]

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
              <Txt size={15} weight="700">{t('chat.processText.title')}</Txt>
              <View style={[s.tagRow, { flexDirection: dir.row }]}>
                <Tag kind={readOnly ? 'gray' : 'green'}>
                  {readOnly ? t('chat.processText.readOnly') : t('chat.processText.editable')}
                </Tag>
              </View>
            </View>
            <HeaderButton onPress={onClose} accessibilityLabel={t('chat.processText.closeA11y')}>
              <Icon name="x" size={15} color={C.textDim} />
            </HeaderButton>
          </View>

          <ScrollView
            style={s.scroll}
            contentContainerStyle={s.scrollBody}
            keyboardShouldPersistTaps="handled"
          >
            <View style={s.quoteBox}>
              <ScrollView style={s.quoteScroll} nestedScrollEnabled>
                <Text style={[s.quoteText, rtlText]} selectable>
                  {text}
                </Text>
              </ScrollView>
            </View>

            <View style={[s.chips, { flexDirection: dir.row }]}>
              {actions.map((a) => (
                <Pressable
                  key={a.kind}
                  onPress={() => stage(a.kind)}
                  accessibilityRole="button"
                  accessibilityLabel={a.label}
                  style={({ pressed }) => [s.chip, { flexDirection: dir.row }, pressed && s.pressed]}
                >
                  <Icon name={a.icon} size={14} color={C.accent} />
                  <Txt size={12.5} weight="600" color={C.text}>{a.label}</Txt>
                </Pressable>
              ))}
            </View>

            <TextInput
              style={[s.input, rtlText]}
              value={customNote}
              onChangeText={setCustomNote}
              placeholder={t('chat.processText.customPlaceholder')}
              placeholderTextColor={C.textFaint}
              accessibilityLabel={t('chat.processText.customA11y')}
            />

            <Txt size={11} color={C.textFaint} style={s.note}>
              {t('chat.processText.stageNote')}
            </Txt>

            <GhostBtn
              label={t('chat.processText.addToDraft')}
              onPress={stageRaw}
              style={s.fullBtn}
            />

            {!readOnly ? (
              <View style={s.replaceSection}>
                <View style={[s.replaceHead, { flexDirection: dir.row }]}>
                  <Txt size={12} weight="700" color={C.textDim}>
                    {t('chat.processText.replaceTitle')}
                  </Txt>
                  {lastAssistantText ? (
                    <Pressable
                      onPress={() => setReplacement(lastAssistantText)}
                      accessibilityRole="button"
                      accessibilityLabel={t('chat.processText.useLastReply')}
                      style={({ pressed }) => [pressed && s.pressed]}
                    >
                      <Txt size={11} weight="600" color={C.accentText}>
                        {t('chat.processText.useLastReply')}
                      </Txt>
                    </Pressable>
                  ) : null}
                </View>
                <TextInput
                  style={[s.input, s.replaceInput, rtlText]}
                  value={replacement}
                  onChangeText={setReplacement}
                  multiline
                  placeholder={t('chat.processText.replacePlaceholder')}
                  placeholderTextColor={C.textFaint}
                  accessibilityLabel={t('chat.processText.replaceA11y')}
                />
                <PrimaryBtn
                  label={t('chat.processText.replaceAction')}
                  onPress={() => { void handleReplace() }}
                  disabled={replacing || !replacement.trim()}
                  style={s.fullBtn}
                />
              </View>
            ) : null}
          </ScrollView>
        </SheetCard>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const makeS = () => StyleSheet.create({
  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  card: { maxHeight: '85%', paddingBottom: 22 },
  head: { alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 6, marginBottom: 10 },
  headText: { flex: 1, gap: 4 },
  tagRow: { alignItems: 'center', gap: 6 },
  scroll: { flexGrow: 0 },
  scrollBody: { gap: 10, paddingBottom: 4 },
  quoteBox: {
    backgroundColor: C.bgWell,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 12,
    padding: 10,
  },
  quoteScroll: { maxHeight: 110 },
  quoteText: { color: C.text, fontSize: 13, lineHeight: 19 },
  chips: { flexWrap: 'wrap', gap: 8 },
  chip: {
    alignItems: 'center',
    gap: 6,
    backgroundColor: C.bgCard,
    borderWidth: 1,
    borderColor: C.borderStrong,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 38,
  },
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
  note: { lineHeight: 16 },
  fullBtn: { width: '100%', minHeight: 40 },
  replaceSection: {
    marginTop: 4,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: C.border,
    gap: 8,
  },
  replaceHead: { alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  replaceInput: { minHeight: 72, maxHeight: 140, textAlignVertical: 'top' },
  pressed: { opacity: 0.65 },
})
