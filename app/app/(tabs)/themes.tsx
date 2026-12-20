import React, { useMemo, useState } from 'react'
import { View, StyleSheet } from 'react-native'
import { useStore } from '@nanostores/react'
import * as Haptics from 'expo-haptics'
import { ScreenShell } from '../../src/components/ScreenShell'
import { showAlert } from '../../src/components/AlertDialog'
import { Icon } from '../../src/components/Icon'
import {
  Card,
  GhostBtn,
  PrimaryBtn,
  ScreenScroll,
  Segmented,
  Tag,
  Txt,
} from '../../src/components/ui'
import {
  C,
  useStyles,
  setTheme,
  themeId,
  userThemesAtom,
  resolveTheme,
  listPublishedThemes,
  listSavedThemes,
  listDraftThemes,
  type ThemeDefinition,
  type ResolvedTheme,
} from '../../src/lib/theme'
import { resumeTheme, deleteUserTheme } from '../../src/lib/themeDraft'
import { useDir, useT } from '../../src/lib/strings'

type FilterKey = 'published' | 'saved' | 'drafts'

/**
 * Themes — the published gallery, the user's saved themes and unfinished
 * drafts, all backed by the Slice 1 theme library atoms. Applying a theme
 * calls setTheme() (persisted and live); resuming a draft opens a live session
 * and the agent draft bar takes over above the screen.
 */
export default function Themes() {
  const s = useStyles(makeS)
  const t = useT()
  const library = useStore(userThemesAtom)
  const activeId = useStore(themeId)
  const [filter, setFilter] = useState<FilterKey>('published')

  const lists = useMemo(() => {
    void library
    return {
      published: listPublishedThemes(),
      saved: listSavedThemes(),
      drafts: listDraftThemes(),
    }
  }, [library])

  const filters = [
    { key: 'published' as const, label: t('themes.filter.published') },
    { key: 'saved' as const, label: t('themes.filter.saved') },
    { key: 'drafts' as const, label: t('themes.filter.drafts') },
  ]

  const applyTheme = (id: string) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    void setTheme(id).catch(() => {})
  }

  const resume = (id: string) => {
    void Haptics.selectionAsync()
    try {
      resumeTheme(id)
    } catch (e) {
      void showAlert(t('themes.title'), e instanceof Error ? e.message : String(e))
    }
  }

  const confirmDelete = (theme: ThemeDefinition) => {
    void showAlert(t('themes.delete.title'), t('themes.delete.body', { name: theme.name }), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('common.delete'),
        style: 'destructive',
        onPress: () => {
          deleteUserTheme(theme.id)
        },
      },
    ])
  }

  return (
    <ScreenShell title={t('themes.title')}>
      <ScreenScroll contentContainerStyle={s.content}>
        <Segmented options={filters} value={filter} onChange={setFilter} style={s.seg} />

        {filter === 'published' ? (
          <View style={s.list}>
            {lists.published.map((theme) => (
              <ThemeCard
                key={theme.id}
                theme={theme}
                active={activeId === theme.id}
                onApply={() => applyTheme(theme.id)}
              />
            ))}
          </View>
        ) : filter === 'saved' ? (
          lists.saved.length ? (
            <View style={s.list}>
              {lists.saved.map((theme) => (
                <ThemeCard
                  key={theme.id}
                  theme={theme}
                  active={activeId === theme.id}
                  onApply={() => applyTheme(theme.id)}
                  onDelete={() => confirmDelete(theme)}
                />
              ))}
            </View>
          ) : (
            <EmptyState
              title={t('themes.saved.empty.title')}
              body={t('themes.saved.empty.body')}
            />
          )
        ) : lists.drafts.length ? (
          <View style={s.list}>
            {lists.drafts.map((theme) => (
              <ThemeCard
                key={theme.id}
                theme={theme}
                active={false}
                onResume={() => resume(theme.id)}
                onDelete={() => confirmDelete(theme)}
              />
            ))}
          </View>
        ) : (
          <EmptyState
            title={t('themes.drafts.empty.title')}
            body={t('themes.drafts.empty.body')}
          />
        )}
      </ScreenScroll>
    </ScreenShell>
  )
}

function EmptyState({ title, body }: { title: string; body: string }) {
  const s = useStyles(makeS)
  return (
    <Card style={s.empty}>
      <Icon name="palette" size={26} color={C.textMuted} />
      <Txt size={14} weight="700">{title}</Txt>
      <Txt size={12} color={C.textFaint} center style={s.emptyBody}>
        {body}
      </Txt>
    </Card>
  )
}

function ThemeCard({
  theme,
  active,
  onApply,
  onResume,
  onDelete,
}: {
  theme: ThemeDefinition
  active: boolean
  onApply?: () => void
  onResume?: () => void
  onDelete?: () => void
}) {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()

  const resolved = useMemo<ResolvedTheme | null>(() => {
    try {
      return resolveTheme(theme)
    } catch {
      return null
    }
  }, [theme])

  const appearanceLabel =
    theme.appearance === 'light' ? t('themes.appearance.light') : t('themes.appearance.dark')
  const cardA11y = onResume
    ? t('themes.resumeA11y', { name: theme.name })
    : active
      ? t('themes.cardActiveA11y', { name: theme.name })
      : t('themes.cardApplyA11y', { name: theme.name })
  const cardPress = onResume ?? (active ? undefined : onApply)

  return (
    <Card
      style={[s.card, active && s.cardActive]}
      onPress={cardPress}
      accessibilityLabel={cardA11y}
    >
      <View style={[s.cardTop, { flexDirection: dir.row }]}>
        <ThemePreview theme={theme} resolved={resolved} />
        <View style={s.cardBody}>
          <View style={[s.titleRow, { flexDirection: dir.row }]}>
            <Txt size={14} weight="700" numberOfLines={1} style={s.name}>
              {theme.name}
            </Txt>
            {active ? <Icon name="check" size={15} color={C.accent} /> : null}
          </View>
          <View style={[s.tagsRow, { flexDirection: dir.row }]}>
            <Tag kind={theme.appearance === 'light' ? 'amber' : 'gray'}>{appearanceLabel}</Tag>
            {theme.builtin ? <Tag kind="gray">{t('themes.builtin')}</Tag> : null}
            {active ? <Tag kind="accent">{t('themes.action.active')}</Tag> : null}
          </View>
          {theme.description ? (
            <Txt size={11.5} color={C.textFaint} numberOfLines={2} style={s.desc}>
              {theme.description}
            </Txt>
          ) : null}
          {theme.author ? (
            <Txt size={10.5} color={C.textMuted} numberOfLines={1}>
              {t('themes.byAuthor', { author: theme.author })}
            </Txt>
          ) : null}
        </View>
      </View>

      <View style={[s.cardActions, { flexDirection: dir.row }]}>
        {onResume ? (
          <PrimaryBtn
            small
            label={t('themes.action.resume')}
            onPress={onResume}
            accessibilityLabel={t('themes.resumeA11y', { name: theme.name })}
          />
        ) : (
          <PrimaryBtn
            small
            label={active ? t('themes.action.active') : t('themes.action.apply')}
            onPress={onApply}
            disabled={active}
            accessibilityLabel={cardA11y}
          />
        )}
        {onDelete ? (
          <GhostBtn
            small
            label={t('themes.action.delete')}
            onPress={onDelete}
            accessibilityLabel={t('themes.deleteA11y', { name: theme.name })}
          />
        ) : null}
      </View>
    </Card>
  )
}

function ThemePreview({
  theme,
  resolved,
}: {
  theme: ThemeDefinition
  resolved: ResolvedTheme | null
}) {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const c = resolved?.colors
  const cardRadius = resolved ? Math.max(4, Math.min(resolved.shapes.radiusCard, 18)) : 10
  const bubbleRadius = resolved ? Math.max(3, Math.min(resolved.shapes.radiusBubble, 12)) : 8

  if (!c) {
    return (
      <View
        accessibilityLabel={t('themes.colorPreviewA11y', { name: theme.name })}
        style={[s.preview, { backgroundColor: C.bgCard, borderColor: C.borderStrong, borderRadius: cardRadius }]}
      />
    )
  }

  return (
    <View
      accessibilityLabel={t('themes.colorPreviewA11y', { name: theme.name })}
      style={[
        s.preview,
        { backgroundColor: c.bg, borderColor: c.borderStrong, borderRadius: cardRadius },
      ]}
    >
      <View
        style={[
          s.previewCard,
          {
            backgroundColor: c.bgCard,
            borderColor: c.border,
            borderRadius: Math.max(3, cardRadius - 3),
          },
        ]}
      >
        <View
          style={[
            s.previewBubble,
            { backgroundColor: c.userBubble, borderRadius: bubbleRadius },
          ]}
        >
          <View style={[s.previewBubbleLine, { backgroundColor: c.userText }]} />
        </View>
        <View style={[s.previewLine, { backgroundColor: c.textDim }]} />
        <View style={[s.previewLineShort, { backgroundColor: c.textMuted }]} />
      </View>
      <View style={[s.swatchRow, { flexDirection: dir.row }]}>
        <View style={[s.swatch, { backgroundColor: c.accent, borderColor: c.borderStrong }]} />
        <View style={[s.swatch, { backgroundColor: c.blush, borderColor: c.borderStrong }]} />
        <View style={[s.swatch, { backgroundColor: c.accentText, borderColor: c.borderStrong }]} />
      </View>
    </View>
  )
}

const makeS = () => StyleSheet.create({
  content: { paddingBottom: 32 },
  seg: { marginBottom: 12 },
  list: { gap: 10 },

  card: { padding: 10, marginBottom: 0 },
  cardActive: { borderColor: C.accent },
  cardTop: { alignItems: 'flex-start', gap: 10 },
  cardBody: { flex: 1, minWidth: 0, gap: 5 },
  titleRow: { alignItems: 'center', gap: 6 },
  name: { flex: 1, minWidth: 0 },
  tagsRow: { alignItems: 'center', gap: 5, flexWrap: 'wrap' },
  desc: { lineHeight: 15 },
  cardActions: { alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 10 },

  preview: {
    width: 78,
    height: 76,
    padding: 6,
    borderWidth: 1,
    justifyContent: 'space-between',
  },
  previewCard: {
    flex: 1,
    paddingHorizontal: 5,
    paddingVertical: 4,
    borderWidth: 1,
    justifyContent: 'center',
    gap: 4,
  },
  previewBubble: {
    width: '72%',
    height: 15,
    paddingHorizontal: 4,
    justifyContent: 'center',
  },
  previewBubbleLine: { width: '100%', height: 3, borderRadius: 2 },
  previewLine: { width: '84%', height: 3, borderRadius: 2 },
  previewLineShort: { width: '56%', height: 3, borderRadius: 2 },
  swatchRow: { gap: 4, marginTop: 5 },
  swatch: { width: 11, height: 11, borderRadius: 6, borderWidth: 1 },

  empty: { alignItems: 'center', gap: 6, paddingVertical: 26, paddingHorizontal: 16 },
  emptyBody: { lineHeight: 17 },
})
