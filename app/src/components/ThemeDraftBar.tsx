import React from 'react'
import { View, Pressable, ScrollView, StyleSheet } from 'react-native'
import { useStore } from '@nanostores/react'
import * as Haptics from 'expo-haptics'
import { Icon } from './Icon'
import { Txt } from './ui'
import { C, S, useStyles } from '../lib/theme'
import {
  draftSessionAtom,
  undoDraft,
  saveDraft,
  saveDraftAsDraft,
  publishDraft,
  cancelDraft,
} from '../lib/themeDraft'
import { useDir, useT } from '../lib/strings'

/**
 * Live draft bar mounted at the top of ScreenShell's body while an agent
 * theme draft is open (`draftSessionAtom !== null`). Every edit is already
 * live in the running app; these controls finalize or discard the session.
 */
export function ThemeDraftBar() {
  const s = useStyles(makeS)
  const dir = useDir()
  const t = useT()
  const session = useStore(draftSessionAtom)
  if (!session) return null

  const canUndo = session.cursor > 0

  const run = (action: () => void, haptic: 'selection' | 'impact' = 'impact') => {
    if (haptic === 'selection') void Haptics.selectionAsync()
    else void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    try {
      action()
    } catch {
      // Enabled controls only call valid lifecycle transitions; ignore races.
    }
  }

  return (
    <View style={s.wrap} accessibilityLabel={t('themes.draft.barA11y')}>
      <View style={[s.head, { flexDirection: dir.row }]}>
        <Icon name="sparkles" size={14} color={C.accentText} />
        <Txt
          size={12}
          weight="600"
          color={C.text}
          numberOfLines={1}
          style={s.label}
        >
          {t('themes.draft.label', { name: session.name })}
        </Txt>
        <View style={s.liveChip}>
          <Txt size={9.5} weight="700" color={C.accentText}>
            {t('themes.draft.live')}
          </Txt>
        </View>
        <Txt size={9.5} mono color={C.textFaint}>
          {t('themes.draft.revision', { rev: session.revision })}
        </Txt>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[s.actions, { flexDirection: dir.row }]}
      >
        <DraftAction
          label={t('themes.draft.undo')}
          a11yLabel={t('themes.draft.undoA11y')}
          disabled={!canUndo}
          onPress={() => run(() => { undoDraft() }, 'selection')}
        />
        <DraftAction
          label={t('themes.draft.save')}
          a11yLabel={t('themes.draft.saveA11y')}
          onPress={() => run(() => { saveDraft() })}
        />
        <DraftAction
          label={t('themes.draft.draft')}
          a11yLabel={t('themes.draft.draftA11y')}
          onPress={() => run(() => { saveDraftAsDraft() })}
        />
        <DraftAction
          label={t('themes.draft.publish')}
          a11yLabel={t('themes.draft.publishA11y')}
          primary
          onPress={() => run(() => { publishDraft() })}
        />
        <DraftAction
          label={t('themes.draft.cancel')}
          a11yLabel={t('themes.draft.cancelA11y')}
          onPress={() => run(() => { cancelDraft() }, 'selection')}
        />
      </ScrollView>
    </View>
  )
}

function DraftAction({
  label,
  a11yLabel,
  onPress,
  disabled,
  primary,
}: {
  label: string
  a11yLabel: string
  onPress: () => void
  disabled?: boolean
  primary?: boolean
}) {
  const s = useStyles(makeS)
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      accessibilityState={{ disabled: !!disabled }}
      hitSlop={2}
      style={({ pressed }) => [
        s.action,
        primary && s.actionPrimary,
        disabled && s.actionDisabled,
        pressed && !disabled && s.actionPressed,
      ]}
    >
      <Txt size={11.5} weight={primary ? '700' : '600'} color={primary ? C.onAccent : C.text}>
        {label}
      </Txt>
    </Pressable>
  )
}

const makeS = () => StyleSheet.create({
  wrap: {
    backgroundColor: C.bgCard,
    borderBottomWidth: 1,
    borderBottomColor: C.border,
    paddingHorizontal: 10,
    paddingTop: 6,
    paddingBottom: 7,
    gap: 5,
  },
  head: { alignItems: 'center', gap: 6 },
  label: { flex: 1, minWidth: 0 },
  liveChip: {
    backgroundColor: C.accentSoft,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  actions: { gap: 6, alignItems: 'center' },
  action: {
    minHeight: 40,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: C.bgElev,
    borderWidth: 1,
    borderColor: C.borderStrong,
    borderRadius: S.radiusChip,
  },
  actionPrimary: {
    backgroundColor: C.accent,
    borderColor: C.accent,
  },
  actionDisabled: { opacity: 0.4 },
  actionPressed: { opacity: 0.7 },
})
