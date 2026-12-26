import React from 'react'
import { View, Pressable, StyleSheet } from 'react-native'
import { useStore } from '@nanostores/react'
import * as Haptics from 'expo-haptics'
import { Icon } from './Icon'
import { Txt } from './ui'
import { showAlert } from './AlertDialog'
import { C, S, assetWarningsAtom, useStyles } from '../lib/theme'
import {
  draftSessionAtom,
  undoDraft,
  redoDraft,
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
 *
 * Actions use intent verbs: Keep changes (commit in place / activate), Save as
 * copy (fork a draft copy), Publish, and Discard. The bar wraps instead of
 * scrolling so Discard is never hidden on narrow screens or in RTL.
 */
export function ThemeDraftBar() {
  const s = useStyles(makeS)
  const dir = useDir()
  const t = useT()
  const session = useStore(draftSessionAtom)
  const warnings = useStore(assetWarningsAtom)
  if (!session) return null

  const canUndo = session.cursor > 0
  const canRedo = session.cursor < session.history.length - 1
  const modeLabel = session.editingId
    ? t('themes.draft.editingLabel', { name: session.name })
    : t('themes.draft.newLabel', { name: session.name })

  const run = async (action: () => unknown | Promise<unknown>, haptic: 'selection' | 'impact' = 'impact') => {
    if (haptic === 'selection') void Haptics.selectionAsync()
    else void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    try {
      await action()
    } catch (e) {
      void showAlert(t('themes.title'), e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <View style={s.wrap} accessibilityLabel={t('themes.draft.barA11y')}>
      <View style={[s.head, { flexDirection: dir.row }]}>
        <Icon name="sparkles" size={14} color={C.accentText} />
        <Txt size={12} weight="600" color={C.text} numberOfLines={1} style={s.label}>
          {modeLabel}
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

      <View style={[s.actions, { flexDirection: dir.row }]}>
        <DraftAction
          label={t('themes.draft.undo')}
          a11yLabel={t('themes.draft.undoA11y')}
          disabled={!canUndo}
          onPress={() => run(() => { undoDraft() }, 'selection')}
        />
        <DraftAction
          label={t('themes.draft.redo')}
          a11yLabel={t('themes.draft.redoA11y')}
          disabled={!canRedo}
          onPress={() => run(() => { redoDraft() }, 'selection')}
        />
        <DraftAction
          label={t('themes.draft.keep')}
          a11yLabel={t('themes.draft.keepA11y')}
          primary
          onPress={() => run(() => saveDraft())}
        />
        <DraftAction
          label={t('themes.draft.saveCopy')}
          a11yLabel={t('themes.draft.saveCopyA11y')}
          onPress={() => run(() => saveDraftAsDraft())}
        />
        <DraftAction
          label={t('themes.draft.publish')}
          a11yLabel={t('themes.draft.publishA11y')}
          onPress={() => run(() => publishDraft())}
        />
        <DraftAction
          label={t('themes.draft.discard')}
          a11yLabel={t('themes.draft.discardA11y')}
          danger
          onPress={() => run(() => cancelDraft(), 'selection')}
        />
      </View>
      {warnings.length ? (
        <Txt size={10.5} color={C.amber} numberOfLines={2} style={s.warning}>
          {warnings[0]}
        </Txt>
      ) : null}
    </View>
  )
}

function DraftAction({
  label,
  a11yLabel,
  onPress,
  disabled,
  primary,
  danger,
}: {
  label: string
  a11yLabel: string
  onPress: () => void
  disabled?: boolean
  primary?: boolean
  danger?: boolean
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
        danger && s.actionDanger,
        disabled && s.actionDisabled,
        pressed && !disabled && s.actionPressed,
      ]}
    >
      <Txt
        size={11.5}
        weight={primary ? '700' : '600'}
        color={primary ? C.onAccent : danger ? C.red : C.text}
      >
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
  actions: { gap: 6, alignItems: 'center', flexWrap: 'wrap' },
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
  actionDanger: {
    borderColor: C.redBorder,
  },
  actionDisabled: { opacity: 0.4 },
  actionPressed: { opacity: 0.7 },
  warning: { marginTop: 2 },
})
