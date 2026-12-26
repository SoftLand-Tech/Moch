import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native'
import { useStore } from '@nanostores/react'
import * as Haptics from 'expo-haptics'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ScreenShell } from '../../src/components/ScreenShell'
import { ThemeDraftBar } from '../../src/components/ThemeDraftBar'
import { showAlert } from '../../src/components/AlertDialog'
import { Icon } from '../../src/components/Icon'
import {
  Card,
  FilterChip,
  GhostBtn,
  HeaderButton,
  PrimaryBtn,
  ScreenScroll,
  Segmented,
  SheetBackdrop,
  SheetCard,
  SheetGrabber,
  SheetHeader,
  Tag,
  Txt,
  type SegmentOption,
} from '../../src/components/ui'
import {
  C,
  S,
  BUNDLED_BODY_FONT_IDS,
  BUNDLED_MONO_FONT_IDS,
  WALLPAPER_DEFAULT_SHADE,
  WALLPAPER_PRESET_IDS,
  isThemeOverridden,
  listDraftThemes,
  listPublishedThemes,
  listSavedThemes,
  resetTheme,
  resolveTheme,
  setTheme,
  themeAppearance,
  themeId,
  draftSessionAtom,
  themeVersion,
  themeWorkspaceDirs,
  useStyles,
  useThemeExtras,
  userThemesAtom,
  type ThemeDefinition,
  type ThemeFonts,
  type ThemeIcons,
  type ThemeWallpaper,
  type WallpaperPresetId,
  type ResolvedTheme,
} from '../../src/lib/theme'
import { applyThemeExtrasPatch, deleteUserTheme, publishTheme, resumeTheme } from '../../src/lib/themeDraft'
import {
  listCustomIconPacks,
  listWorkspaceFonts,
  pickAndImportFont,
  pickAndImportWallpaper,
} from '../../src/lib/themeAssetImport'
import { WALLPAPER_ASSETS, wallpaperImageSource } from '../../src/lib/wallpaperAssets'
import { useDir, useT } from '../../src/lib/strings'

type FilterKey = 'all' | 'published' | 'saved' | 'drafts'
type Translate = (key: string, vars?: Record<string, string | number>) => string
type SizeKey = 'compact' | 'default' | 'large'
type ShadeKey = 'subtle' | 'medium' | 'strong'
type ExtrasPatch = {
  fonts?: Partial<ThemeFonts>
  wallpaper?: ThemeWallpaper
  icons?: Partial<ThemeIcons>
}

const FONT_LABELS: Record<string, string> = {
  inter: 'Inter',
  lora: 'Lora',
  'space-grotesk': 'Space Grotesk',
  'jetbrains-mono': 'JetBrains Mono',
  'fira-code': 'Fira Code',
}

const SIZE_SCALE: Record<SizeKey, number> = {
  compact: 0.9,
  default: 1,
  large: 1.15,
}

const SHADE_VALUES: Record<ShadeKey, number> = {
  subtle: 0.2,
  medium: 0.35,
  strong: 0.55,
}

function fontDisplayName(ref: string, t: Translate): string {
  if (FONT_LABELS[ref]) return FONT_LABELS[ref]
  if (ref.startsWith('custom:fonts/')) {
    const name = ref.slice('custom:fonts/'.length).replace(/\.[^.]+$/, '')
    return t('themes.typography.customFontLabel', { name })
  }
  return ref
}

function presetDisplayName(preset: WallpaperPresetId, t: Translate): string {
  return t(`themes.wallpaper.preset.${preset}`)
}

function wallpaperDisplayName(wallpaper: ThemeWallpaper | undefined, t: Translate): string {
  if (!wallpaper || wallpaper.kind === 'none') return t('themes.wallpaper.none')
  if (wallpaper.kind === 'preset') return presetDisplayName(wallpaper.preset, t)
  return wallpaper.source.slice('custom:images/'.length)
}

function iconPackDisplayName(pack: string, t: Translate): string {
  if (pack === 'lucide') return t('themes.icons.lucide')
  if (pack === 'ionicons') return t('themes.icons.ionicons')
  if (pack.startsWith('custom:icons/')) {
    return t('themes.icons.customPrefix', { name: pack.slice('custom:icons/'.length) })
  }
  return pack
}

function sizeKeyFor(scale: number): SizeKey {
  if (scale < 0.95) return 'compact'
  if (scale > 1.07) return 'large'
  return 'default'
}

function shadeKeyFor(shade: number | undefined): ShadeKey {
  const value = shade ?? WALLPAPER_DEFAULT_SHADE
  if (value <= 0.27) return 'subtle'
  if (value <= 0.45) return 'medium'
  return 'strong'
}

function withWallpaperShade(wallpaper: ThemeWallpaper, shade: number): ThemeWallpaper {
  if (wallpaper.kind === 'preset') {
    return { kind: 'preset', preset: wallpaper.preset, shade, opacity: wallpaper.opacity ?? 1 }
  }
  if (wallpaper.kind === 'image') {
    return { kind: 'image', source: wallpaper.source, shade, opacity: wallpaper.opacity ?? 1 }
  }
  return { kind: 'none' }
}

/**
 * Themes — the published gallery, the user's saved themes and unfinished
 * drafts, all backed by the Slice 1 theme library atoms. Applying a theme
 * calls setTheme() (persisted and live); resuming a draft opens a live session
 * and the agent draft bar takes over above the screen. The Customize sheet
 * edits the active theme's fonts, wallpaper and icon pack live.
 */
export default function Themes() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const library = useStore(userThemesAtom)
  const activeId = useStore(themeId)
  const openDraft = useStore(draftSessionAtom)
  const liveActiveId = openDraft ? (openDraft.editingId ?? openDraft.id) : activeId
  const themeVer = useStore(themeVersion)
  const [filter, setFilter] = useState<FilterKey>('all')
  const [customizeOpen, setCustomizeOpen] = useState(false)

  const lists = useMemo(() => {
    void library
    void themeVer
    const published = listPublishedThemes()
    const saved = listSavedThemes()
    const drafts = listDraftThemes()
    const seen = new Set<string>()
    const all = [...published, ...saved, ...drafts].filter((t) => {
      if (seen.has(t.id)) return false
      seen.add(t.id)
      return true
    })
    return { all, published, saved, drafts }
  }, [library, themeVer])

  const filters = [
    { key: 'all' as const, label: t('themes.filter.all') },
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
      resumeTheme({ id })
    } catch (e) {
      void showAlert(t('themes.title'), e instanceof Error ? e.message : String(e))
    }
  }

  const publish = async (theme: ThemeDefinition) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    try {
      await publishTheme(theme.id)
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

  const confirmReset = (theme: ThemeDefinition) => {
    void showAlert(t('themes.reset.title'), t('themes.reset.body', { name: theme.name }), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('themes.action.reset'),
        style: 'destructive',
        onPress: () => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
          try {
            resetTheme(theme.id)
          } catch (e) {
            void showAlert(t('themes.title'), e instanceof Error ? e.message : String(e))
          }
        },
      },
    ])
  }

  const openCustomize = () => {
    void Haptics.selectionAsync()
    setCustomizeOpen(true)
  }

  return (
    <ScreenShell title={t('themes.title')}>
      <ScreenScroll contentContainerStyle={s.content}>
        <ThemeDraftBar />
        <PrimaryBtn
          onPress={openCustomize}
          accessibilityLabel={t('themes.customize.a11y')}
          style={s.customizeBtn}
        >
          <View style={[s.customizeBtnRow, { flexDirection: dir.row }]}>
            <Icon name="palette" size={16} color={C.onAccent} />
            <Txt size={13} weight="600" color={C.onAccent}>
              {t('themes.customize.button')}
            </Txt>
          </View>
        </PrimaryBtn>

        <Segmented options={filters} value={filter} onChange={setFilter} style={s.seg} />

        {filter === 'all' ? (
          <View style={s.list}>
            {lists.all.map((theme) => {
              const overridden = isThemeOverridden(theme.id) || Boolean(theme.overridden)
              const isDraft = theme.status === 'draft'
              return (
                <ThemeCard
                  key={theme.id}
                  theme={theme}
                  active={!isDraft && liveActiveId === theme.id}
                  overriddenBuiltin={overridden && Boolean(theme.builtin)}
                  onApply={isDraft ? undefined : () => applyTheme(theme.id)}
                  onResume={isDraft ? () => resume(theme.id) : undefined}
                  onPublish={!theme.builtin && theme.status !== 'published' ? () => void publish(theme) : undefined}
                  onReset={overridden && theme.builtin ? () => confirmReset(theme) : undefined}
                  onDelete={!theme.builtin ? () => confirmDelete(theme) : undefined}
                />
              )
            })}
          </View>
        ) : filter === 'published' ? (
          <View style={s.list}>
            {lists.published.map((theme) => {
              const overridden = isThemeOverridden(theme.id) || Boolean(theme.overridden)
              return (
                <ThemeCard
                  key={theme.id}
                  theme={theme}
                  active={liveActiveId === theme.id}
                  overriddenBuiltin={overridden && Boolean(theme.builtin)}
                  onApply={() => applyTheme(theme.id)}
                  onReset={overridden && theme.builtin ? () => confirmReset(theme) : undefined}
                  onDelete={!theme.builtin ? () => confirmDelete(theme) : undefined}
                />
              )
            })}
          </View>
        ) : filter === 'saved' ? (
          lists.saved.length ? (
            <View style={s.list}>
              {lists.saved.map((theme) => (
                <ThemeCard
                  key={theme.id}
                  theme={theme}
                  active={liveActiveId === theme.id}
                  overriddenBuiltin={isThemeOverridden(theme.id) || Boolean(theme.overridden)}
                  onApply={() => applyTheme(theme.id)}
                  onPublish={!theme.builtin ? () => void publish(theme) : undefined}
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
                overriddenBuiltin={isThemeOverridden(theme.id) || Boolean(theme.overridden)}
                onResume={() => resume(theme.id)}
                onPublish={!theme.builtin ? () => void publish(theme) : undefined}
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
      <CustomizeSheet visible={customizeOpen} onClose={() => setCustomizeOpen(false)} />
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

function CustomizeSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const insets = useSafeAreaInsets()
  const { height } = useWindowDimensions()
  const extras = useThemeExtras()
  const appearance = useStore(themeAppearance)
  const [fonts, setFonts] = useState<string[]>([])
  const [iconPacks, setIconPacks] = useState<string[]>([])
  const [busy, setBusy] = useState<'body' | 'mono' | 'wallpaper' | null>(null)

  const refreshAssets = useCallback(async () => {
    const [fontRefs, packs] = await Promise.all([listWorkspaceFonts(), listCustomIconPacks()])
    setFonts(fontRefs)
    setIconPacks(packs)
  }, [])

  useEffect(() => {
    if (visible) void refreshAssets()
  }, [visible, refreshAssets])

  if (!visible) return null

  const apply = async (patch: ExtrasPatch) => {
    void Haptics.selectionAsync()
    try {
      await applyThemeExtrasPatch(patch)
    } catch (e) {
      void showAlert(t('themes.customize.errorTitle'), e instanceof Error ? e.message : String(e))
    }
  }

  const importFont = async (kind: 'body' | 'mono') => {
    setBusy(kind)
    try {
      const imported = await pickAndImportFont(kind)
      if (!imported) return
      await refreshAssets()
      apply(kind === 'body' ? { fonts: { body: imported.ref } } : { fonts: { mono: imported.ref } })
    } catch (e) {
      void showAlert(
        t('themes.typography.importErrorTitle'),
        e instanceof Error ? e.message : String(e),
      )
    } finally {
      setBusy(null)
    }
  }

  const chooseWallpaperImage = async () => {
    setBusy('wallpaper')
    try {
      const imported = await pickAndImportWallpaper()
      if (!imported) return
      apply({
        wallpaper: {
          kind: 'image',
          source: imported.ref,
          shade: currentShade,
          opacity: 1,
        },
      })
    } catch (e) {
      void showAlert(
        t('themes.wallpaper.importErrorTitle'),
        e instanceof Error ? e.message : String(e),
      )
    } finally {
      setBusy(null)
    }
  }

  const currentWallpaper = extras.wallpaper
  const currentShade =
    currentWallpaper.kind === 'none'
      ? WALLPAPER_DEFAULT_SHADE
      : currentWallpaper.shade ?? WALLPAPER_DEFAULT_SHADE
  const wallpaperSource =
    currentWallpaper.kind === 'none'
      ? null
      : wallpaperImageSource(currentWallpaper, themeWorkspaceDirs().images)
  const shadeColor = appearance === 'light' ? C.bg : C.scrim

  const extraBody =
    extras.fonts.body.startsWith('custom:fonts/') ? [extras.fonts.body] : []
  const extraMono =
    extras.fonts.mono.startsWith('custom:fonts/') ? [extras.fonts.mono] : []
  const bodyFontRefs = Array.from(
    new Set<string>([...BUNDLED_BODY_FONT_IDS, ...extraBody, ...fonts]),
  )
  const monoFontRefs = Array.from(
    new Set<string>([...BUNDLED_MONO_FONT_IDS, ...extraMono, ...fonts]),
  )
  const currentPack = extras.icons.pack
  const packRefs = Array.from(
    new Set<string>([
      'lucide',
      'ionicons',
      ...iconPacks,
      ...(currentPack !== 'lucide' && currentPack !== 'ionicons' ? [currentPack] : []),
    ]),
  )

  const sizeOptions: SegmentOption<SizeKey>[] = [
    { key: 'compact', label: t('themes.typography.sizeCompact') },
    { key: 'default', label: t('themes.typography.sizeDefault') },
    { key: 'large', label: t('themes.typography.sizeLarge') },
  ]
  const shadeOptions: SegmentOption<ShadeKey>[] = [
    { key: 'subtle', label: t('themes.wallpaper.shadeSubtle') },
    { key: 'medium', label: t('themes.wallpaper.shadeMedium') },
    { key: 'strong', label: t('themes.wallpaper.shadeStrong') },
  ]
  const scrollMaxHeight = Math.min(520, Math.max(260, Math.round(height * 0.62)))

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={s.sheetRoot}>
        <SheetBackdrop onPress={onClose} />
        <SheetCard style={[s.sheetCard, { paddingBottom: Math.max(insets.bottom + 12, 18) }]}>
          <SheetGrabber />
          <View style={[s.sheetHeadRow, { flexDirection: dir.row }]}>
            <View style={s.sheetHeadBody}>
              <SheetHeader title={t('themes.customize.title')} sub={t('themes.customize.liveHint')} />
            </View>
            <HeaderButton onPress={onClose} accessibilityLabel={t('common.close')}>
              <Icon name="x" size={14} color={C.textDim} />
            </HeaderButton>
          </View>

          <ScrollView
            style={[s.sheetScroll, { maxHeight: scrollMaxHeight }]}
            contentContainerStyle={s.sheetScrollBody}
            keyboardShouldPersistTaps="handled"
          >
            {/* Typography */}
            <View style={s.sectionBlock}>
              <Txt size={12} weight="700" color={C.textDim} style={s.sectionTitle}>
                {t('themes.typography.section')}
              </Txt>

              <Txt size={11.5} color={C.textFaint}>{t('themes.typography.bodyFont')}</Txt>
              <View style={[s.chipsRow, { flexDirection: dir.row }]}>
                {bodyFontRefs.map((ref) => {
                  const label = fontDisplayName(ref, t)
                  return (
                    <FilterChip
                      key={ref}
                      selected={extras.fonts.body === ref}
                      onPress={() => apply({ fonts: { body: ref } })}
                      accessibilityLabel={t('themes.typography.bodyFontA11y', { name: label })}
                    >
                      {label}
                    </FilterChip>
                  )
                })}
              </View>
              <View style={[s.rowWrap, { flexDirection: dir.row }]}>
                <GhostBtn
                  small
                  label={t('themes.typography.importFont')}
                  onPress={() => void importFont('body')}
                  disabled={busy !== null}
                  accessibilityLabel={t('themes.typography.importFontA11y')}
                />
              </View>

              <View style={s.divider} />

              <Txt size={11.5} color={C.textFaint}>{t('themes.typography.monoFont')}</Txt>
              <View style={[s.chipsRow, { flexDirection: dir.row }]}>
                {monoFontRefs.map((ref) => {
                  const label = fontDisplayName(ref, t)
                  return (
                    <FilterChip
                      key={ref}
                      selected={extras.fonts.mono === ref}
                      onPress={() => apply({ fonts: { mono: ref } })}
                      accessibilityLabel={t('themes.typography.monoFontA11y', { name: label })}
                    >
                      {label}
                    </FilterChip>
                  )
                })}
              </View>
              <View style={[s.rowWrap, { flexDirection: dir.row }]}>
                <GhostBtn
                  small
                  label={t('themes.typography.importMonoFont')}
                  onPress={() => void importFont('mono')}
                  disabled={busy !== null}
                  accessibilityLabel={t('themes.typography.importMonoFontA11y')}
                />
              </View>

              <View style={s.divider} />

              <Txt size={11.5} color={C.textFaint}>{t('themes.typography.textSize')}</Txt>
              <Segmented
                options={sizeOptions}
                value={sizeKeyFor(extras.fonts.scale)}
                onChange={(key) => apply({ fonts: { scale: SIZE_SCALE[key] } })}
              />
            </View>

            <View style={s.divider} />

            {/* Wallpaper */}
            <View style={s.sectionBlock}>
              <Txt size={12} weight="700" color={C.textDim} style={s.sectionTitle}>
                {t('themes.wallpaper.section')}
              </Txt>

              {wallpaperSource ? (
                <View style={s.wpPreview} accessibilityLabel={t('themes.wallpaper.previewA11y')}>
                  <Image
                    source={wallpaperSource}
                    resizeMode="cover"
                    style={[
                      StyleSheet.absoluteFill,
                      {
                        opacity: currentWallpaper.kind === 'none' ? 1 : currentWallpaper.opacity ?? 1,
                      },
                    ]}
                  />
                  <View
                    pointerEvents="none"
                    style={[
                      StyleSheet.absoluteFill,
                      {
                        backgroundColor: shadeColor,
                        opacity: currentWallpaper.kind === 'none' ? 0 : currentShade,
                      },
                    ]}
                  />
                </View>
              ) : null}

              <View style={[s.wpGrid, { flexDirection: dir.row }]}>
                <Pressable
                  onPress={() => apply({ wallpaper: { kind: 'none' } })}
                  accessibilityRole="button"
                  accessibilityLabel={t('themes.wallpaper.optionA11y', {
                    name: t('themes.wallpaper.none'),
                  })}
                  accessibilityState={{ selected: currentWallpaper.kind === 'none' }}
                  style={({ pressed }) => [
                    s.wpTile,
                    currentWallpaper.kind === 'none' && s.wpTileSelected,
                    pressed && s.pressed,
                  ]}
                >
                  <View
                    style={[
                      s.wpThumbWrap,
                      currentWallpaper.kind === 'none' && s.wpThumbSelected,
                    ]}
                  >
                    <Icon
                      name="circle-x"
                      size={20}
                      color={currentWallpaper.kind === 'none' ? C.accentText : C.textMuted}
                    />
                  </View>
                  <Txt
                    size={10.5}
                    weight={currentWallpaper.kind === 'none' ? '600' : '400'}
                    color={currentWallpaper.kind === 'none' ? C.accentText : C.textDim}
                    center
                    numberOfLines={1}
                    style={s.wpLabel}
                  >
                    {t('themes.wallpaper.none')}
                  </Txt>
                </Pressable>

                {WALLPAPER_PRESET_IDS.map((preset) => {
                  const selected =
                    currentWallpaper.kind === 'preset' && currentWallpaper.preset === preset
                  const label = presetDisplayName(preset, t)
                  return (
                    <Pressable
                      key={preset}
                      onPress={() =>
                        apply({
                          wallpaper: {
                            kind: 'preset',
                            preset,
                            shade: currentShade,
                            opacity: 1,
                          },
                        })
                      }
                      accessibilityRole="button"
                      accessibilityLabel={t('themes.wallpaper.optionA11y', { name: label })}
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        s.wpTile,
                        selected && s.wpTileSelected,
                        pressed && s.pressed,
                      ]}
                    >
                      <View style={[s.wpThumbWrap, selected && s.wpThumbSelected]}>
                        <Image
                          source={WALLPAPER_ASSETS[preset]}
                          resizeMode="cover"
                          style={s.wpThumb}
                        />
                      </View>
                      <Txt
                        size={10.5}
                        weight={selected ? '600' : '400'}
                        color={selected ? C.accentText : C.textDim}
                        center
                        numberOfLines={1}
                        style={s.wpLabel}
                      >
                        {label}
                      </Txt>
                    </Pressable>
                  )
                })}
              </View>

              <View style={[s.rowWrap, { flexDirection: dir.row }]}>
                <GhostBtn
                  small
                  label={t('themes.wallpaper.chooseImage')}
                  onPress={() => void chooseWallpaperImage()}
                  disabled={busy !== null}
                  accessibilityLabel={t('themes.wallpaper.chooseImageA11y')}
                />
                {currentWallpaper.kind === 'image' ? (
                  <Txt size={11} color={C.textFaint} numberOfLines={1} style={s.growText}>
                    {t('themes.wallpaper.customImage', {
                      name: currentWallpaper.source.slice('custom:images/'.length),
                    })}
                  </Txt>
                ) : null}
              </View>

              {currentWallpaper.kind !== 'none' ? (
                <>
                  <Txt size={11.5} color={C.textFaint}>{t('themes.wallpaper.shade')}</Txt>
                  <Segmented
                    options={shadeOptions}
                    value={shadeKeyFor(currentWallpaper.shade)}
                    onChange={(key) =>
                      apply({
                        wallpaper: withWallpaperShade(currentWallpaper, SHADE_VALUES[key]),
                      })
                    }
                  />
                </>
              ) : null}
            </View>

            <View style={s.divider} />

            {/* Icon pack */}
            <View style={s.sectionBlock}>
              <Txt size={12} weight="700" color={C.textDim} style={s.sectionTitle}>
                {t('themes.icons.section')}
              </Txt>
              <View style={[s.chipsRow, { flexDirection: dir.row }]}>
                {packRefs.map((pack) => {
                  const label = iconPackDisplayName(pack, t)
                  return (
                    <FilterChip
                      key={pack}
                      selected={extras.icons.pack === pack}
                      onPress={() => apply({ icons: { pack } })}
                      accessibilityLabel={t('themes.icons.optionA11y', { name: label })}
                    >
                      {label}
                    </FilterChip>
                  )
                })}
              </View>
              <Txt size={10.5} color={C.textFaint} style={s.hint}>
                {t('themes.icons.hint')}
              </Txt>
            </View>
          </ScrollView>
        </SheetCard>
      </View>
    </Modal>
  )
}

function ThemeCard({
  theme,
  active,
  overriddenBuiltin,
  onApply,
  onResume,
  onPublish,
  onDelete,
  onReset,
}: {
  theme: ThemeDefinition
  active: boolean
  overriddenBuiltin?: boolean
  onApply?: () => void
  onResume?: () => void
  onPublish?: () => void
  onDelete?: () => void
  onReset?: () => void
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
  const isCustomized =
    Boolean(overriddenBuiltin) || isThemeOverridden(theme.id) || Boolean(theme.overridden)
  const metaFont = fontDisplayName(resolved?.fonts.body ?? theme.fonts?.body ?? 'inter', t)
  const metaWallpaper = wallpaperDisplayName(
    resolved?.wallpaper ?? theme.wallpaper,
    t,
  )
  const metaIcons = iconPackDisplayName(
    resolved?.icons.pack ?? theme.icons?.pack ?? 'lucide',
    t,
  )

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
            {isCustomized ? <Tag kind="amber">{t('themes.customized')}</Tag> : null}
            {active ? <Tag kind="accent">{t('themes.action.active')}</Tag> : null}
          </View>
          {theme.description ? (
            <Txt size={11.5} color={C.textFaint} numberOfLines={2} style={s.desc}>
              {theme.description}
            </Txt>
          ) : null}
          <Txt size={10.5} color={C.textMuted} numberOfLines={2} style={s.cardMeta}>
            {t('themes.meta.line', {
              font: metaFont,
              wallpaper: metaWallpaper,
              icons: metaIcons,
            })}
          </Txt>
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
        {onPublish ? (
          <PrimaryBtn
            small
            label={t('themes.action.publish')}
            onPress={onPublish}
            accessibilityLabel={t('themes.publishA11y', { name: theme.name })}
          />
        ) : null}
        {onReset ? (
          <GhostBtn
            small
            label={t('themes.action.reset')}
            onPress={onReset}
            accessibilityLabel={t('themes.resetA11y', { name: theme.name })}
          />
        ) : null}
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

  const wallpaper = resolved.wallpaper
  const wallpaperSource =
    wallpaper.kind === 'none'
      ? null
      : wallpaperImageSource(wallpaper, themeWorkspaceDirs().images)
  const wallpaperShade =
    wallpaper.kind === 'none' ? 0 : wallpaper.shade ?? WALLPAPER_DEFAULT_SHADE
  const wallpaperOpacity = wallpaper.kind === 'none' ? 1 : wallpaper.opacity ?? 1
  const shadeColor = resolved.definition.appearance === 'light' ? c.bg : c.scrim

  return (
    <View
      accessibilityLabel={t('themes.colorPreviewA11y', { name: theme.name })}
      style={[
        s.preview,
        { backgroundColor: c.bg, borderColor: c.borderStrong, borderRadius: cardRadius },
      ]}
    >
      {wallpaperSource ? (
        <>
          <Image
            source={wallpaperSource}
            resizeMode="cover"
            style={[StyleSheet.absoluteFill, { opacity: wallpaperOpacity }]}
          />
          {wallpaperShade > 0 ? (
            <View
              pointerEvents="none"
              style={[
                StyleSheet.absoluteFill,
                { backgroundColor: shadeColor, opacity: wallpaperShade },
              ]}
            />
          ) : null}
        </>
      ) : null}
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
  customizeBtn: { marginBottom: 10, minHeight: 40 },
  customizeBtnRow: { alignItems: 'center', gap: 7 },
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
  cardMeta: { lineHeight: 14 },
  cardActions: { alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 10 },

  preview: {
    width: 78,
    height: 76,
    padding: 6,
    borderWidth: 1,
    justifyContent: 'space-between',
    overflow: 'hidden',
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

  // Customize sheet
  sheetRoot: { flex: 1, justifyContent: 'flex-end' },
  sheetCard: { gap: 10, overflow: 'hidden' },
  sheetHeadRow: { alignItems: 'flex-start', gap: 8 },
  sheetHeadBody: { flex: 1, minWidth: 0 },
  sheetScroll: { flexGrow: 0 },
  sheetScrollBody: { gap: 10, paddingBottom: 4 },
  sectionBlock: { gap: 6 },
  sectionTitle: { marginTop: 2 },
  chipsRow: { flexWrap: 'wrap', gap: 6, alignItems: 'center' },
  rowWrap: { alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  growText: { flex: 1, minWidth: 80 },
  divider: { height: 1, backgroundColor: C.borderSoft, marginVertical: 2 },
  hint: { lineHeight: 16 },
  pressed: { opacity: 0.6 },

  wpPreview: {
    height: 76,
    borderRadius: S.radiusChip,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: C.border,
    backgroundColor: C.bgWell,
    marginBottom: 2,
  },
  wpGrid: { flexWrap: 'wrap', gap: 8, alignItems: 'flex-start' },
  wpTile: {
    width: 72,
    alignItems: 'center',
    gap: 4,
    borderRadius: 9,
    padding: 3,
  },
  wpTileSelected: { backgroundColor: C.accentSoft },
  wpThumbWrap: {
    width: 66,
    height: 42,
    borderRadius: 8,
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: C.border,
    backgroundColor: C.bgWell,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wpThumbSelected: { borderColor: C.accent },
  wpThumb: { width: '100%', height: '100%' },
  wpLabel: { maxWidth: 68 },
})
