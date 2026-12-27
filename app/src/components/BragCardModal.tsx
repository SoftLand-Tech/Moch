/**
 * BragCardModal — local-only share card preview & exporter.
 *
 * Previews a DESIGN.md Mocheme card (#0a0813 ground, #151220 card, #f6ece1 cream,
 * single #f79236 stamp, #4ade80 mint "On this phone" status dot) with redaction
 * ON by default, optional user-editable excerpt, and local-only Mochi Almanac
 * stats. Exports via RN Share.share (text) or expo-sharing (local SVG file in
 * cacheDirectory) — never transmits anything to a server.
 *
 * Keyboard avoidance follows app/AGENTS.md rule #2 (BUG-133): RNKC
 * KeyboardAvoidingView with behavior="padding" as the Modal's full-screen root.
 */
import React, { useMemo, useState } from 'react'
import {
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { useStore } from '@nanostores/react'
import * as Clipboard from 'expo-clipboard'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { Icon } from './Icon'
import { MochiMark } from './MochiMark'
import { SheetGrabber, Txt } from './ui'
import {
  BRAG_APP_VERSION,
  BRAG_PALETTE,
  BRAG_SITE_HOST,
  buildBragCardSvg,
  computeAlmanacStats,
  formatBragCardText,
  redactForShare,
  stripMarkdownForCard,
} from '../lib/bragCard'
import { messages, type ChatMessage } from '../lib/chat'
import { thinkerAtom } from '../lib/thinker'
import { localeAtom, useDir, useT } from '../lib/strings'
import { C, FF, useStyles } from '../lib/theme'

export function BragCardModal({
  visible,
  message,
  onClose,
}: {
  visible: boolean
  message: ChatMessage
  onClose: () => void
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  const t = useT()
  const locale = useStore(localeAtom)
  const thinker = useStore(thinkerAtom)
  const allMessages = useStore(messages)

  const defaultExcerpt = useMemo(
    () => stripMarkdownForCard(message.text).slice(0, 420),
    [message.text],
  )

  const [hideSecrets, setHideSecrets] = useState(true)
  const [includeStats, setIncludeStats] = useState(true)
  const [editing, setEditing] = useState(false)
  const [draftExcerpt, setDraftExcerpt] = useState(defaultExcerpt)
  const [extraHide, setExtraHide] = useState('')
  const [copied, setCopied] = useState(false)
  const [busySvg, setBusySvg] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const stats = useMemo(() => computeAlmanacStats(allMessages), [allMessages])

  const extraSubstrings = useMemo(
    () =>
      extraHide
        .split(/[\n,]/)
        .map((part) => part.trim())
        .filter(Boolean),
    [extraHide],
  )

  const rawExcerpt = editing ? draftExcerpt : defaultExcerpt
  const redacted = useMemo(
    () => redactForShare(rawExcerpt, { hidePathsAndKeys: hideSecrets, extraSubstrings }),
    [rawExcerpt, hideSecrets, extraSubstrings],
  )

  const thinkerLabel = thinker === 'opencode' ? t('brag.thinkerOpencode') : t('brag.thinkerHermes')
  const statsLabels = useMemo(
    () => ({
      turns: t('brag.stat.turns'),
      messages: t('brag.stat.messages'),
      activeDays: t('brag.stat.days'),
      streak: t('brag.stat.streak'),
    }),
    [t],
  )

  const cardInput = useMemo(
    () => ({
      excerpt: redacted.text.trim() || t('brag.emptyExcerpt'),
      stats,
      thinkerLabel,
      includeStats,
      versionLabel: BRAG_APP_VERSION,
      locale,
      onPhoneLabel: t('brag.onPhone'),
      almanacLabel: t('brag.almanac'),
      footerLine: t('brag.footer'),
      statsLabels,
    }),
    [redacted.text, stats, thinkerLabel, includeStats, locale, t, statsLabels],
  )

  const shareText = useMemo(() => formatBragCardText(cardInput), [cardInput])

  const isUserCancellation = (err: unknown): boolean => {
    const code = (err as { code?: string } | null)?.code ?? ''
    const message = err instanceof Error ? err.message : String(err ?? '')
    const haystack = `${code} ${message}`.toLowerCase()
    return (
      code === 'ERR_CANCELED' ||
      code === 'ERR_SHARING_CANCELED' ||
      haystack.includes('cancel') ||
      haystack.includes('dismiss')
    )
  }

  const errorMessage = (err: unknown, fallback: string): string => {
    if (err instanceof Error && err.message) return err.message
    if (typeof err === 'string' && err) return err
    return fallback
  }

  const onShareText = async () => {
    setErrorMsg(null)
    try {
      await Share.share({ message: shareText })
    } catch (err) {
      // The share sheet rejecting because the user dismissed it is not a
      // failure; only surface genuine errors.
      if (isUserCancellation(err)) return
      setErrorMsg(errorMessage(err, t('brag.svgUnavailable')))
    }
  }

  const onShareSvg = async () => {
    if (busySvg) return
    setErrorMsg(null)
    setBusySvg(true)
    let uri: string | null = null
    try {
      const available = await Sharing.isAvailableAsync()
      if (!available || !FileSystem.cacheDirectory) {
        setErrorMsg(t('brag.svgUnavailable'))
        return
      }
      const svg = buildBragCardSvg({
        ...cardInput,
        footerLine: BRAG_SITE_HOST,
      })
      uri = `${FileSystem.cacheDirectory}moch-card-${Date.now()}.svg`
      await FileSystem.writeAsStringAsync(uri, svg, { encoding: FileSystem.EncodingType.UTF8 })
      await Sharing.shareAsync(uri, {
        mimeType: 'image/svg+xml',
        dialogTitle: t('brag.title'),
      })
    } catch (err) {
      // User dismissing the share sheet is expected and not an "unavailable"
      // device state. Real write/share failures keep their actual message.
      if (isUserCancellation(err)) return
      setErrorMsg(errorMessage(err, t('brag.svgUnavailable')))
    } finally {
      // Best-effort cleanup of the temporary SVG; the OS share sheet has
      // already read the file by the time shareAsync settles.
      if (uri) {
        FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {})
      }
      setBusySvg(false)
    }
  }

  const onCopy = () => {
    void Clipboard.setStringAsync(shareText)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      })
      .catch((err) => {
        setErrorMsg(errorMessage(err, t('brag.svgUnavailable')))
      })
  }

  if (!visible) return null

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <KeyboardAvoidingView style={s.root} behavior="padding">
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: C.scrim }]}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('common.close')}
        />
        <SafeAreaView style={s.sheetSafe} edges={['bottom']}>
          <View style={s.sheet}>
            <SheetGrabber />

            <View style={[s.head, { flexDirection: dir.row }]}>
              <View style={s.headCopy}>
                <Txt size={15} weight="700" style={{ textAlign: dir.textAlign, writingDirection: dir.writingDirection }}>
                  {t('brag.title')}
                </Txt>
                <Text style={[s.subtitle, { textAlign: dir.textAlign, writingDirection: dir.writingDirection }]}>
                  {t('brag.subtitle')}
                </Text>
              </View>
              <Pressable
                style={({ pressed }) => [s.closeBtn, pressed && s.pressed]}
                onPress={onClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t('common.close')}
              >
                <Icon name="close" size={18} color={C.textDim} />
              </Pressable>
            </View>

            <ScrollView
              style={s.scroll}
              contentContainerStyle={s.scrollContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {/* DESIGN.md card preview (always authentic Mocheme night/cream/mint/orange grammar) */}
              <View style={s.cardFrame}>
                <View style={s.cardInner}>
                  <View style={[s.cardTop, { flexDirection: dir.row }]}>
                    <View style={[s.brandRow, { flexDirection: dir.row }]}>
                      <MochiMark size={22} />
                      <Text style={s.brandName}>Moch</Text>
                      <View style={s.thinkerPill}>
                        <Text style={s.thinkerPillText}>{thinkerLabel}</Text>
                      </View>
                    </View>
                    <View style={[s.mintPill, { flexDirection: dir.row }]}>
                      <View style={s.mintDot} />
                      <Text style={s.mintText}>{t('brag.onPhone')}</Text>
                    </View>
                  </View>

                  <View style={s.cardRule} />

                  <Text
                    style={[
                      s.excerptText,
                      { textAlign: dir.textAlign, writingDirection: dir.writingDirection },
                    ]}
                    numberOfLines={8}
                  >
                    {cardInput.excerpt}
                  </Text>

                  {includeStats ? (
                    <View style={s.almanacWrap}>
                      <Text style={[s.almanacEyebrow, { textAlign: dir.textAlign }]}>
                        {t('brag.almanac').toUpperCase()}
                      </Text>
                      <View style={[s.statsGrid, { flexDirection: dir.row }]}>
                        <View style={s.statCell}>
                          <Text style={s.statKey}>{t('brag.stat.turns').toUpperCase()}</Text>
                          <Text style={s.statVal}>{stats.turns}</Text>
                        </View>
                        <View style={s.statDivider} />
                        <View style={s.statCell}>
                          <Text style={s.statKey}>{t('brag.stat.messages').toUpperCase()}</Text>
                          <Text style={s.statVal}>{stats.totalMessages}</Text>
                        </View>
                        <View style={s.statDivider} />
                        <View style={s.statCell}>
                          <Text style={s.statKey}>{t('brag.stat.days').toUpperCase()}</Text>
                          <Text style={s.statVal}>{stats.activeDays}</Text>
                        </View>
                        <View style={s.statDivider} />
                        <View style={s.statCell}>
                          <Text style={s.statKey}>{t('brag.stat.streak').toUpperCase()}</Text>
                          <Text style={s.statVal}>{stats.longestReplyStreak}d</Text>
                        </View>
                      </View>
                    </View>
                  ) : null}

                  <View style={s.cardRule} />

                  <View style={[s.cardFoot, { flexDirection: dir.row }]}>
                    <View style={[s.footLeft, { flexDirection: dir.row }]}>
                      <View style={s.stamp}>
                        <Text style={s.stampText}>LOCAL-FIRST</Text>
                      </View>
                      <Text style={s.footHost} numberOfLines={1}>{BRAG_SITE_HOST}</Text>
                    </View>
                    <Text style={s.footVer}>v{BRAG_APP_VERSION}</Text>
                  </View>
                </View>
              </View>

              {/* Privacy & excerpt controls */}
              <View style={s.controlsCard}>
                <View style={[s.toggleRow, { flexDirection: dir.row }]}>
                  <View style={s.toggleCopy}>
                    <View style={[s.toggleTitleRow, { flexDirection: dir.row }]}>
                      <Icon name="shield-check" size={14} color={BRAG_PALETTE.green} />
                      <Text style={s.toggleTitle}>{t('brag.hideSecrets')}</Text>
                      {redacted.redactedCount > 0 ? (
                        <View style={s.countPill}>
                          <Text style={s.countPillText}>
                            {t('brag.redactedCount', { n: redacted.redactedCount })}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={[s.toggleHint, { textAlign: dir.textAlign, writingDirection: dir.writingDirection }]}>
                      {t('brag.hideSecretsHint')}
                    </Text>
                  </View>
                  <Switch
                    value={hideSecrets}
                    onValueChange={setHideSecrets}
                    trackColor={{ false: BRAG_PALETTE.navy, true: BRAG_PALETTE.green }}
                    thumbColor={BRAG_PALETTE.cream}
                    accessibilityLabel={t('brag.hideSecrets')}
                  />
                </View>

                <View style={s.ctrlDivider} />

                <View style={[s.toggleRow, { flexDirection: dir.row }]}>
                  <Text style={[s.toggleTitle, { flex: 1, textAlign: dir.textAlign, writingDirection: dir.writingDirection }]}>
                    {t('brag.includeAlmanac')}
                  </Text>
                  <Switch
                    value={includeStats}
                    onValueChange={setIncludeStats}
                    trackColor={{ false: BRAG_PALETTE.navy, true: BRAG_PALETTE.accent }}
                    thumbColor={BRAG_PALETTE.cream}
                    accessibilityLabel={t('brag.includeAlmanac')}
                  />
                </View>

                <View style={s.ctrlDivider} />

                <View style={[s.toggleRow, { flexDirection: dir.row }]}>
                  <Text style={[s.toggleTitle, { flex: 1, textAlign: dir.textAlign, writingDirection: dir.writingDirection }]}>
                    {t('brag.editExcerpt')}
                  </Text>
                  <Switch
                    value={editing}
                    onValueChange={setEditing}
                    trackColor={{ false: BRAG_PALETTE.navy, true: BRAG_PALETTE.accent }}
                    thumbColor={BRAG_PALETTE.cream}
                    accessibilityLabel={t('brag.editExcerpt')}
                  />
                </View>

                {editing ? (
                  <View style={s.editArea}>
                    <TextInput
                      style={[s.excerptInput, { textAlign: dir.textAlign, writingDirection: dir.writingDirection }]}
                      value={draftExcerpt}
                      onChangeText={setDraftExcerpt}
                      multiline
                      maxLength={600}
                      placeholder={t('brag.editExcerptPlaceholder')}
                      placeholderTextColor={BRAG_PALETTE.faint}
                      accessibilityLabel={t('brag.editExcerpt')}
                    />
                    <Text style={[s.inputLabel, { textAlign: dir.textAlign, writingDirection: dir.writingDirection }]}>
                      {t('brag.hideWordLabel')}
                    </Text>
                    <TextInput
                      style={[s.hideInput, { textAlign: dir.textAlign, writingDirection: dir.writingDirection }]}
                      value={extraHide}
                      onChangeText={setExtraHide}
                      placeholder={t('brag.hideWordPlaceholder')}
                      placeholderTextColor={BRAG_PALETTE.faint}
                      accessibilityLabel={t('brag.hideWordLabel')}
                    />
                  </View>
                ) : null}
              </View>

              {errorMsg ? (
                <Text style={[s.errorText, { textAlign: dir.textAlign, writingDirection: dir.writingDirection }]}>
                  {errorMsg}
                </Text>
              ) : null}
            </ScrollView>

            {/* One orange primary action per region (DESIGN.md) */}
            <View style={[s.actions, { flexDirection: dir.row }]}>
              <Pressable
                style={({ pressed }) => [s.primaryBtn, pressed && s.pressed]}
                onPress={() => { void onShareText() }}
                accessibilityRole="button"
                accessibilityLabel={t('brag.shareText')}
              >
                <Icon name="share-outline" size={16} color={BRAG_PALETTE.onAccent} />
                <Text style={s.primaryText}>{t('brag.shareText')}</Text>
              </Pressable>

              <Pressable
                style={({ pressed }) => [s.ghostBtn, (pressed || busySvg) && s.pressed]}
                onPress={() => { void onShareSvg() }}
                disabled={busySvg}
                accessibilityRole="button"
                accessibilityLabel={t('brag.shareSvg')}
              >
                <Text style={s.ghostText}>{t('brag.shareSvg')}</Text>
              </Pressable>

              <Pressable
                style={({ pressed }) => [s.copyBtn, pressed && s.pressed]}
                onPress={() => { void onCopy() }}
                accessibilityRole="button"
                accessibilityLabel={copied ? t('common.copied') : t('brag.copyText')}
              >
                <Icon
                  name={copied ? 'checkmark' : 'copy-outline'}
                  size={17}
                  color={copied ? BRAG_PALETTE.green : BRAG_PALETTE.cream}
                />
              </Pressable>
            </View>
          </View>
        </SafeAreaView>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const makeS = () => StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  sheetSafe: { width: '100%' },
  sheet: {
    backgroundColor: C.bgElev,
    borderTopWidth: 1,
    borderColor: C.borderStrong,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 14,
    maxHeight: '90%',
  },
  head: { alignItems: 'flex-start', gap: 10, marginBottom: 10 },
  headCopy: { flex: 1, minWidth: 0 },
  subtitle: { color: C.textFaint, fontSize: 11.5, lineHeight: 16, marginTop: 2, fontFamily: FF.regular },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: C.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { opacity: 0.7 },
  scroll: { flexGrow: 0 },
  scrollContent: { gap: 12, paddingBottom: 10 },

  // Card preview uses DESIGN.md literal palette so exports stay on-brand in any theme.
  cardFrame: {
    backgroundColor: BRAG_PALETTE.bg,
    borderRadius: 16,
    padding: 10,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.line,
  },
  cardInner: {
    backgroundColor: BRAG_PALETTE.card,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.lineStrong,
    padding: 14,
    gap: 12,
  },
  cardTop: { alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  brandRow: { alignItems: 'center', gap: 7, flexShrink: 1 },
  brandName: { color: BRAG_PALETTE.text, fontSize: 15, fontFamily: FF.bold, letterSpacing: -0.3 },
  thinkerPill: {
    backgroundColor: BRAG_PALETTE.elevated,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.line,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  thinkerPillText: { color: BRAG_PALETTE.dim, fontSize: 10.5, fontFamily: FF.semibold },
  mintPill: {
    alignItems: 'center',
    gap: 5,
    backgroundColor: BRAG_PALETTE.greenTint,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  mintDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: BRAG_PALETTE.green,
  },
  mintText: { color: BRAG_PALETTE.green, fontSize: 10.5, fontFamily: FF.bold },
  cardRule: { height: 1, backgroundColor: BRAG_PALETTE.line },
  excerptText: {
    color: BRAG_PALETTE.cream,
    fontSize: 13.5,
    lineHeight: 20,
    fontFamily: FF.medium,
  },
  almanacWrap: { gap: 6 },
  almanacEyebrow: {
    color: BRAG_PALETTE.faint,
    fontSize: 10,
    fontFamily: FF.semibold,
    letterSpacing: 1.4,
  },
  statsGrid: {
    backgroundColor: BRAG_PALETTE.bgSoft,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.line,
    borderRadius: 12,
    paddingVertical: 8,
    alignItems: 'center',
  },
  statCell: { flex: 1, alignItems: 'center', gap: 2, paddingHorizontal: 4 },
  statDivider: { width: 1, height: 28, backgroundColor: BRAG_PALETTE.line },
  statKey: { color: BRAG_PALETTE.faint, fontSize: 9, fontFamily: FF.semibold, letterSpacing: 0.8 },
  statVal: { color: BRAG_PALETTE.cream, fontSize: 14, fontFamily: FF.monoMedium },
  cardFoot: { alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  footLeft: { alignItems: 'center', gap: 8, flexShrink: 1 },
  stamp: {
    backgroundColor: BRAG_PALETTE.accent,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  stampText: { color: BRAG_PALETTE.onAccent, fontSize: 9.5, fontFamily: FF.bold, letterSpacing: 0.7 },
  footHost: { color: BRAG_PALETTE.dim, fontSize: 11, fontFamily: FF.medium, flexShrink: 1 },
  footVer: { color: BRAG_PALETTE.faint, fontSize: 10.5, fontFamily: FF.mono },

  // Controls
  controlsCard: {
    backgroundColor: BRAG_PALETTE.bgSoft,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.line,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  toggleRow: {
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    minHeight: 46,
    paddingVertical: 6,
  },
  toggleCopy: { flex: 1, minWidth: 0, gap: 2 },
  toggleTitleRow: { alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  toggleTitle: { color: BRAG_PALETTE.cream, fontSize: 13, fontFamily: FF.semibold },
  toggleHint: { color: BRAG_PALETTE.faint, fontSize: 11, lineHeight: 15, fontFamily: FF.regular },
  countPill: {
    backgroundColor: BRAG_PALETTE.greenTint,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  countPillText: { color: BRAG_PALETTE.green, fontSize: 10, fontFamily: FF.monoMedium },
  ctrlDivider: { height: 1, backgroundColor: BRAG_PALETTE.line },
  editArea: { gap: 8, paddingTop: 4, paddingBottom: 10 },
  excerptInput: {
    minHeight: 74,
    maxHeight: 132,
    backgroundColor: BRAG_PALETTE.card,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.lineStrong,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: BRAG_PALETTE.cream,
    fontSize: 12.5,
    lineHeight: 18,
    fontFamily: FF.regular,
    textAlignVertical: 'top',
  },
  inputLabel: { color: BRAG_PALETTE.dim, fontSize: 11.5, fontFamily: FF.semibold },
  hideInput: {
    minHeight: 40,
    backgroundColor: BRAG_PALETTE.card,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.lineStrong,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: BRAG_PALETTE.cream,
    fontSize: 12.5,
    fontFamily: FF.regular,
  },
  errorText: { color: C.red, fontSize: 11.5, fontFamily: FF.medium, paddingHorizontal: 2 },

  // Actions
  actions: { alignItems: 'center', gap: 8, paddingTop: 8 },
  primaryBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: 999,
    backgroundColor: BRAG_PALETTE.accent,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingHorizontal: 16,
  },
  primaryText: { color: BRAG_PALETTE.onAccent, fontSize: 13.5, fontFamily: FF.bold },
  ghostBtn: {
    minHeight: 44,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.lineStrong,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 15,
  },
  ghostText: { color: BRAG_PALETTE.cream, fontSize: 13, fontFamily: FF.bold },
  copyBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: BRAG_PALETTE.lineStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
