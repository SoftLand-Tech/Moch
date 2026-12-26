/**
 * The Moch UI kit — the primitives every redesigned screen is built from.
 *
 *   flat cards · uppercase section labels · tinted icon tiles · grouped rows
 *   chips (data / value / filter / model / tag) · option & accordion cards
 *   bottom-sheet parts · top/sub bars · ringed hero
 *
 * All colours and shape tokens come from `C` / `S` through `useStyles(makeS)`,
 * so a theme switch restyles the whole kit, and every layout is RTL-aware
 * through `useDir()`. Text uses the named Inter / JetBrains Mono families from
 * `FF`. Every pressable scales to 0.97 over `MOTION.fast` unless reduced motion
 * is on.
 */
import React, { forwardRef, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Animated,
  Pressable,
  ScrollView,
  StyleProp,
  StyleSheet,
  Text,
  TextInput,
  TextInputProps,
  TextProps,
  TextStyle,
  View,
  ViewStyle,
  type LayoutChangeEvent,
  type ScrollViewProps,
} from 'react-native'
import { C, ease, FF, MOTION, S, T, useStyles, useThemeExtras } from '../lib/theme'
import { useDir, useT } from '../lib/strings'
import { Icon, type IconName } from './Icon'
import { BrandLogo, type BrandId } from './BrandLogo'
import { MochiMark } from './MochiMark'
import { useReduceMotion } from './useReduceMotion'

export type { IconName }

// ─── Layout metrics ─────────────────────────────────────────────────────────
export const UI = {
  cardRadius: 12,
  elevRadius: 12,
  inputRadius: 8,
  buttonRadius: 8,
  pillRadius: 999,
  pad: 12,
  cardPad: 10,
  gap: 8,
  screenPadH: 12,
} as const

const ts = (n: number) => Math.round(n * T.fonts.scale * 100) / 100

// ─── Press feedback ─────────────────────────────────────────────────────────

const AnimatedPressable = Animated.createAnimatedComponent(Pressable)

type SurfaceProps = {
  onPress?: () => void
  onLongPress?: () => void
  disabled?: boolean
  accessibilityRole?: 'button' | 'none' | 'summary' | 'link' | 'switch'
  accessibilityLabel?: string
  accessibilityState?: { selected?: boolean; expanded?: boolean; disabled?: boolean; checked?: boolean }
  testID?: string
  hitSlop?: number
  style?: StyleProp<ViewStyle>
  children?: React.ReactNode
}

/** A pressable that dips to 0.97 over `MOTION.fast` and eases back. */
function PressableSurface({
  onPress,
  onLongPress,
  disabled,
  accessibilityRole = 'button',
  accessibilityLabel,
  accessibilityState,
  testID,
  hitSlop,
  style,
  children,
}: SurfaceProps) {
  const reduce = useReduceMotion()
  const scale = useRef(new Animated.Value(1)).current
  const animate = (to: number) => {
    if (reduce) return
    Animated.timing(scale, { toValue: to, duration: MOTION.fast, easing: ease(), useNativeDriver: true }).start()
  }
  return (
    <AnimatedPressable
      onPress={onPress}
      onLongPress={onLongPress}
      disabled={disabled || (!onPress && !onLongPress)}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      testID={testID}
      hitSlop={hitSlop}
      onPressIn={() => animate(0.97)}
      onPressOut={() => animate(1)}
      style={[style, { transform: [{ scale }] }]}
    >
      {children}
    </AnimatedPressable>
  )
}

// ─── Text ───────────────────────────────────────────────────────────────────

function familyForWeight(weight: '400' | '500' | '600' | '700' | '800'): string {
  switch (weight) {
    case '400': return FF.regular
    case '500': return FF.medium
    case '600': return FF.semibold
    default: return FF.bold
  }
}

export interface TxtProps extends TextProps {
  /** Font size in px (mockup values are small: 10–16). */
  size?: number
  weight?: '400' | '500' | '600' | '700' | '800'
  color?: string
  /** Monospace (JetBrains Mono) — URLs, ids, code, cron. */
  mono?: boolean
  center?: boolean
  /** Force LTR text direction (mono data inside an RTL screen). */
  ltr?: boolean
}

/** The app's text primitive: size/weight/colour + Arabic-aware direction. */
export function Txt({
  size = 13,
  weight = '400',
  color,
  mono,
  center,
  ltr,
  style,
  children,
  ...rest
}: TxtProps) {
  const dir = useDir()
  const extras = useThemeExtras()
  const writingDirection = ltr ? 'ltr' : dir.writingDirection
  const textAlign = center ? 'center' : ltr ? 'left' : dir.textAlign
  return (
    <Text
      {...rest}
      style={[
        {
          fontSize: size * extras.fonts.scale,
          fontFamily: mono ? FF.mono : familyForWeight(weight),
          color: color ?? C.text,
          writingDirection,
          textAlign,
        },
        style,
      ]}
    >
      {children}
    </Text>
  )
}

// ─── Surfaces ───────────────────────────────────────────────────────────────

type CardProps = {
  children?: React.ReactNode
  style?: StyleProp<ViewStyle>
  onPress?: () => void
  onLongPress?: () => void
  disabled?: boolean
  accessibilityLabel?: string
  accessibilityRole?: 'button' | 'none' | 'summary'
}

/** Flat card — one step lighter than the page, hairline border. */
export function Card({ children, style, onPress, onLongPress, disabled, accessibilityLabel, accessibilityRole }: CardProps) {
  const s = useStyles(makeS)
  if (onPress || onLongPress) {
    return (
      <PressableSurface
        onPress={onPress}
        onLongPress={onLongPress}
        disabled={disabled}
        accessibilityRole={accessibilityRole ?? 'button'}
        accessibilityLabel={accessibilityLabel}
        style={[s.card, style]}
      >
        {children}
      </PressableSurface>
    )
  }
  return <View style={[s.card, style]}>{children}</View>
}

/** Raised surface — one step above a card. */
export function Elev({
  children,
  style,
}: {
  children?: React.ReactNode
  style?: StyleProp<ViewStyle>
}) {
  const s = useStyles(makeS)
  return <View style={[s.elev, style]}>{children}</View>
}

/** Uppercase tracked section label. */
export function Kicker({ children, style }: { children?: React.ReactNode; style?: StyleProp<TextStyle> }) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <Text
      style={[
        s.kicker,
        {
          textAlign: dir.textAlign,
          writingDirection: dir.writingDirection,
          textTransform: dir.rtl ? 'none' : 'uppercase',
          letterSpacing: dir.rtl ? 0 : 1,
        },
        style,
      ]}
    >
      {children}
    </Text>
  )
}

/** 1px soft separator. */
export function Divider({ style }: { style?: StyleProp<ViewStyle> }) {
  const s = useStyles(makeS)
  return <View style={[s.divider, style]} />
}

// ─── Badges ─────────────────────────────────────────────────────────────────

export type PillKind = 'accent' | 'green' | 'amber' | 'red' | 'neutral'

/** Status pill. */
export function Pill({
  kind = 'accent',
  children,
  style,
  textStyle,
  onPress,
  accessibilityLabel,
}: {
  kind?: PillKind
  children?: React.ReactNode
  style?: StyleProp<ViewStyle>
  textStyle?: StyleProp<TextStyle>
  onPress?: () => void
  accessibilityLabel?: string
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  const content =
    typeof children === 'string' || typeof children === 'number' ? (
      <Txt size={10.5} weight="700" color={pillInk(kind)} style={textStyle}>
        {children}
      </Txt>
    ) : (
      children
    )
  const boxStyle = [s.pill, { flexDirection: dir.row }, pillBackground(kind), style]
  if (!onPress) return <View style={boxStyle}>{content}</View>
  return (
    <PressableSurface onPress={onPress} accessibilityLabel={accessibilityLabel} hitSlop={4} style={boxStyle}>
      {content}
    </PressableSurface>
  )
}

function pillBackground(kind: PillKind): ViewStyle {
  switch (kind) {
    case 'accent': return { backgroundColor: C.accentSoft, borderWidth: 1, borderColor: C.border }
    case 'green': return { backgroundColor: C.greenTint }
    case 'amber': return { backgroundColor: C.amberSoft }
    case 'red': return { backgroundColor: C.redSoft }
    default: return { backgroundColor: C.border }
  }
}

function pillInk(kind: PillKind): string {
  switch (kind) {
    case 'accent': return C.accent
    case 'green': return C.greenSoft
    case 'amber': return C.amber
    case 'red': return C.red
    default: return C.textDim
  }
}

export type DotKind = 'green' | 'amber' | 'red' | 'idle'

/** Status dot. */
export function Dot({ kind = 'idle', size = 8, style }: { kind?: DotKind; size?: number; style?: StyleProp<ViewStyle> }) {
  const color = kind === 'green' ? C.greenSoft : kind === 'amber' ? C.amber : kind === 'red' ? C.red : C.textFaint
  return (
    <View
      style={[{ width: size, height: size, borderRadius: size / 2, backgroundColor: color, flexShrink: 0 }, style]}
    />
  )
}

// ─── Buttons ────────────────────────────────────────────────────────────────

export interface BtnProps {
  label?: string
  children?: React.ReactNode
  onPress?: () => void
  style?: StyleProp<ViewStyle>
  textStyle?: StyleProp<TextStyle>
  disabled?: boolean
  /** Compact padding for inline/card actions. */
  small?: boolean
  accessibilityLabel?: string
  testID?: string
}

/** Filled accent button, 34 high. */
export function PrimaryBtn({
  label,
  children,
  onPress,
  style,
  textStyle,
  disabled,
  small,
  accessibilityLabel,
  testID,
}: BtnProps) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <PressableSurface
      onPress={onPress}
      disabled={disabled || !onPress}
      accessibilityLabel={accessibilityLabel ?? (typeof label === 'string' ? label : undefined)}
      testID={testID}
      style={[s.btnPrimary, { flexDirection: dir.row }, small && s.btnSmall, disabled && s.disabled, style]}
    >
      {children ?? (
        <Txt size={small ? 12 : 13} weight="500" color={C.onAccent} style={textStyle}>
          {label}
        </Txt>
      )}
    </PressableSurface>
  )
}

/** Bordered card-tone button. */
export function GhostBtn({
  label,
  children,
  onPress,
  style,
  textStyle,
  disabled,
  small,
  accessibilityLabel,
  testID,
}: BtnProps) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <PressableSurface
      onPress={onPress}
      disabled={disabled || !onPress}
      accessibilityLabel={accessibilityLabel ?? (typeof label === 'string' ? label : undefined)}
      testID={testID}
      style={[s.btnGhost, { flexDirection: dir.row }, small && s.btnSmall, disabled && s.disabled, style]}
    >
      {children ?? (
        <Txt size={small ? 12 : 13} weight="500" color={C.text} style={textStyle}>
          {label}
        </Txt>
      )}
    </PressableSurface>
  )
}

/** 36 round icon button. */
export function HeaderButton({
  onPress,
  children,
  style,
  accessibilityLabel,
  disabled,
}: {
  onPress?: () => void
  children: React.ReactNode
  style?: StyleProp<ViewStyle>
  accessibilityLabel?: string
  disabled?: boolean
}) {
  const s = useStyles(makeS)
  return (
    <PressableSurface
      onPress={onPress}
      disabled={disabled || !onPress}
      hitSlop={6}
      accessibilityLabel={accessibilityLabel}
      style={[s.shellBtn, disabled && s.disabled, style]}
    >
      {children}
    </PressableSurface>
  )
}

// ─── Inputs ─────────────────────────────────────────────────────────────────

export interface FieldProps extends TextInputProps {
  mono?: boolean
  /** Keep the text LTR (URLs, ids) even in Arabic. */
  ltr?: boolean
  /** Container style (the outer themed box). */
  wrapStyle?: StyleProp<ViewStyle>
}

/** Sunken text field, 36 min height. Forwards its ref to the TextInput. */
export const Field = forwardRef<TextInput, FieldProps>(function Field(
  { mono, ltr, style, wrapStyle, multiline, ...rest },
  ref,
) {
  const dir = useDir()
  const s = useStyles(makeS)
  return (
    <View style={[s.inputWrap, wrapStyle]}>
      <TextInput
        ref={ref}
        {...rest}
        multiline={multiline}
        placeholderTextColor={rest.placeholderTextColor ?? C.textFaint}
        selectionColor={C.accent}
        style={[
          s.input,
          multiline && s.inputMultiline,
          mono && s.monoInput,
          { textAlign: ltr ? 'left' : dir.textAlign, writingDirection: ltr ? 'ltr' : dir.writingDirection },
          style,
        ]}
      />
    </View>
  )
})

// ─── Switches ───────────────────────────────────────────────────────────────

export interface SegmentOption<K extends string = string> {
  key: K
  label: string
}

/** Segmented switch — 30-high tabs; selected = accent outline + tint. */
export function Segmented<K extends string>({
  options,
  value,
  onChange,
  tone = 'card',
  style,
}: {
  options: SegmentOption<K>[]
  value: K
  onChange: (key: K) => void
  tone?: 'card' | 'bg'
  style?: StyleProp<ViewStyle>
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={[s.segWrap, { flexDirection: dir.row }, tone === 'bg' ? { backgroundColor: C.bg } : null, style]}>
      {options.map((o) => {
        const active = o.key === value
        return (
          <PressableSurface
            key={o.key}
            onPress={() => onChange(o.key)}
            accessibilityState={{ selected: active }}
            style={[s.segItem, active && s.segItemOn]}
          >
            <Txt size={12} weight="500" color={active ? C.accentText : C.textDim} center>
              {o.label}
            </Txt>
          </PressableSurface>
        )
      })}
    </View>
  )
}

/** Settings/reasoning toggle — 40 × 24, mint when on. */
export function Toggle({
  value,
  onChange,
  accessibilityLabel,
  style,
}: {
  value: boolean
  onChange: (v: boolean) => void
  accessibilityLabel?: string
  style?: StyleProp<ViewStyle>
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <PressableSurface
      onPress={() => onChange(!value)}
      accessibilityRole="switch"
      accessibilityState={{ checked: value }}
      accessibilityLabel={accessibilityLabel}
      hitSlop={6}
      style={[s.toggleTrack, value && s.toggleTrackOn, style]}
    >
      <View
        style={[
          s.toggleKnob,
          {
            backgroundColor: value ? C.greenSoft : C.textFaint,
            left: dir.rtl ? undefined : 3,
            right: dir.rtl ? 3 : undefined,
            transform: [{ translateX: value ? (dir.rtl ? -16 : 16) : 0 }],
          },
        ]}
      />
    </PressableSurface>
  )
}

// ─── Bottom sheet pieces ────────────────────────────────────────────────────

export function SheetGrabber({ style }: { style?: StyleProp<ViewStyle> }) {
  const s = useStyles(makeS)
  return <View style={[s.grabber, style]} />
}

export function SheetCard({ children, style }: { children?: React.ReactNode; style?: StyleProp<ViewStyle> }) {
  const s = useStyles(makeS)
  return <View style={[s.sheetCard, style]}>{children}</View>
}

/** Scrim for hand-rolled overlays (Modal or absolute fill). */
export function SheetBackdrop({
  children,
  onPress,
  style,
}: {
  children?: React.ReactNode
  onPress?: () => void
  style?: StyleProp<ViewStyle>
}) {
  const s = useStyles(makeS)
  return (
    <Pressable style={[StyleSheet.absoluteFill, s.backdrop, style]} onPress={onPress}>
      {children}
    </Pressable>
  )
}

// ─── Screen scroll ──────────────────────────────────────────────────────────

/** Standard padded scroll container for tab screens. */
export function ScreenScroll({
  children,
  contentContainerStyle,
  style,
  ...rest
}: ScrollViewProps & { children?: React.ReactNode }) {
  const s = useStyles(makeS)
  return (
    <ScrollView
      {...rest}
      style={[s.scroll, style]}
      contentContainerStyle={[s.scrollContent, contentContainerStyle]}
      keyboardShouldPersistTaps={rest.keyboardShouldPersistTaps ?? 'handled'}
    >
      {children}
    </ScrollView>
  )
}

export function Spinner({ size = 'small', color }: { size?: 'small' | 'large'; color?: string }) {
  return <ActivityIndicator size={size} color={color ?? C.textDim} />
}

// ─── New kit: labels, tiles, rows ───────────────────────────────────────────

/** Uppercase tracked section label with an accent icon, count and action. */
export function SectionLabel({
  icon,
  children,
  count,
  action,
}: {
  icon?: IconName
  children: React.ReactNode
  count?: number
  action?: React.ReactNode
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={[s.secRow, { flexDirection: dir.row }]}>
      {icon ? <Icon name={icon} size={14} color={C.accent} /> : null}
      <Txt
        size={10}
        weight="600"
        color={C.textMuted}
        style={{ flex: 1, letterSpacing: dir.rtl ? 0 : 1, textTransform: dir.rtl ? 'none' : 'uppercase' }}
      >
        {children}
      </Txt>
      {count != null ? (
        <View style={s.count}>
          <Txt size={10} weight="500" mono color={C.textDim}>{count}</Txt>
        </View>
      ) : null}
      {action}
    </View>
  )
}

const TILE_DELTA = { sm: -4, md: 0, lg: 4 } as const

/** Tinted rounded icon tile — sm/md/lg are S.tileSize −4/0/+4 (24/28/32). */
export function IconTile({
  name,
  letter,
  size = 'md',
}: {
  name?: IconName
  letter?: string
  size?: 'sm' | 'md' | 'lg'
}) {
  const s = useStyles(makeS)
  const box = S.tileSize + TILE_DELTA[size]
  const radius = size === 'md' ? S.tileRadius : box / 6
  const iconSize = size === 'sm' ? 14 : size === 'lg' ? 18 : 16
  return (
    <View style={[s.tile, { width: box, height: box, borderRadius: radius }]}>
      {letter ? (
        <Txt size={12} weight="600" color={C.accent}>{letter}</Txt>
      ) : name ? (
        <Icon name={name} size={iconSize} color={C.accent} />
      ) : null}
    </View>
  )
}

type RowProps = {
  lead?: React.ReactNode
  title: React.ReactNode
  subtitle?: string
  wrapSubtitle?: boolean
  end?: React.ReactNode
  chevron?: boolean
  external?: boolean
  selected?: boolean
  onPress?: () => void
  onLongPress?: () => void
  accessibilityLabel?: string
  testID?: string
  /** Appended last, so it overrides the default metrics (height, padding, gap). */
  style?: StyleProp<ViewStyle>
}

/** Grouped list row — 42 min height, 10 gap, one-line subtitle. */
export function Row({
  lead,
  title,
  subtitle,
  wrapSubtitle,
  end,
  chevron,
  external,
  selected,
  onPress,
  onLongPress,
  accessibilityLabel,
  testID,
  style,
}: RowProps) {
  const s = useStyles(makeS)
  const dir = useDir()
  const body = (
    <>
      {lead}
      <View style={s.rowBody}>
        {typeof title === 'string' || typeof title === 'number' ? (
          <Txt size={14} weight="600" color={selected ? C.accentText : C.text}>{title}</Txt>
        ) : (
          title
        )}
        {subtitle ? (
          <Txt
            size={11.5}
            color={C.textFaint}
            numberOfLines={wrapSubtitle ? undefined : 1}
            style={{ marginTop: 2 }}
          >
            {subtitle}
          </Txt>
        ) : null}
      </View>
      {end != null && end !== false ? <View style={[s.rowEnd, { flexDirection: dir.row }]}>{end}</View> : null}
      {chevron ? <Icon name={dir.icon.forward} size={18} color={C.textDim} /> : null}
      {external ? <Icon name="external-link" size={18} color={C.textDim} /> : null}
    </>
  )
  const rowStyle = [s.row, { flexDirection: dir.row }, selected && s.rowOn, style]
  if (onPress || onLongPress) {
    return (
      <PressableSurface
        onPress={onPress}
        onLongPress={onLongPress}
        accessibilityLabel={accessibilityLabel}
        accessibilityState={selected != null ? { selected } : undefined}
        testID={testID}
        style={rowStyle}
      >
        {body}
      </PressableSurface>
    )
  }
  return <View style={rowStyle}>{body}</View>
}

/** Card wrapping rows with hairlines between them. */
export function ListGroup({ children }: { children: React.ReactNode }) {
  const s = useStyles(makeS)
  return (
    <View style={s.list}>
      {React.Children.map(children, (child, i) =>
        child == null ? null : <View style={i > 0 ? s.listDivider : undefined}>{child}</View>,
      )}
    </View>
  )
}

// ─── New kit: chips ─────────────────────────────────────────────────────────

/** Compact monospace data chip (counts, model ids). */
export function DataChip({ icon, children }: { icon?: IconName; children: React.ReactNode }) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={[s.dataChip, { flexDirection: dir.row }]}>
      {icon ? <Icon name={icon} size={12} color={C.textFaint} /> : null}
      <Txt size={10} weight="500" mono color={C.textDim}>{children}</Txt>
    </View>
  )
}

export type TagKind = 'green' | 'amber' | 'red' | 'accent' | 'gray'

function tagColors(kind: TagKind): { bg: string; ink: string } {
  switch (kind) {
    case 'green': return { bg: C.greenTint, ink: C.greenSoft }
    case 'amber': return { bg: C.amberSoft, ink: C.amber }
    case 'red': return { bg: C.redSoft, ink: C.red }
    case 'accent': return { bg: C.accentSoft, ink: C.accentText }
    default: return { bg: C.border, ink: C.textFaint }
  }
}

/** Small status tag, 18 high. */
export function Tag({
  kind = 'gray',
  children,
  accessibilityLabel,
}: {
  kind?: TagKind
  children: React.ReactNode
  accessibilityLabel?: string
}) {
  const s = useStyles(makeS)
  const { bg, ink } = tagColors(kind)
  return (
    <View style={[s.tag, { backgroundColor: bg }]} accessible={accessibilityLabel ? true : undefined} accessibilityLabel={accessibilityLabel}>
      <Txt size={10} weight="600" color={ink} style={{ letterSpacing: 0.3 }}>{children}</Txt>
    </View>
  )
}

/** Current-value chip, 26 high. */
export function ValueChip({ icon, children }: { icon?: IconName; children: React.ReactNode }) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={[s.valueChip, { flexDirection: dir.row }]}>
      {icon ? <Icon name={icon} size={15} color={C.textFaint} /> : null}
      <Txt size={11.5} weight="500" color={C.text}>{children}</Txt>
    </View>
  )
}

/** Filter chip, 26 high; selected = accent outline + tint. */
export function FilterChip({
  selected,
  onPress,
  icon,
  count,
  children,
  accessibilityLabel,
}: {
  selected?: boolean
  onPress?: () => void
  icon?: IconName
  count?: number
  children: React.ReactNode
  accessibilityLabel?: string
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  const content = (
    <>
      {icon ? <Icon name={icon} size={15} color={selected ? C.accentText : C.textFaint} /> : null}
      <Txt size={11.5} weight="500" color={selected ? C.accentText : C.textDim}>{children}</Txt>
      {count != null ? (
        <View style={s.filterCount}>
          <Txt size={10} weight="500" mono color={C.textDim}>{count}</Txt>
        </View>
      ) : null}
    </>
  )
  const boxStyle = [s.filterChip, { flexDirection: dir.row }, selected && s.filterChipOn]
  if (!onPress) return <View style={boxStyle}>{content}</View>
  return (
    <PressableSurface
      onPress={onPress}
      accessibilityState={selected != null ? { selected } : undefined}
      accessibilityLabel={accessibilityLabel}
      style={boxStyle}
    >
      {content}
    </PressableSurface>
  )
}

/** Model chip — maker logo + monospace model id. */
export function ModelChip({
  maker,
  children,
  onPress,
}: {
  maker: BrandId
  children: React.ReactNode
  onPress?: () => void
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  const content = (
    <>
      <BrandLogo id={maker} size={14} />
      <Txt size={11} weight="500" mono color={C.text} numberOfLines={1} style={{ flexShrink: 1 }}>{children}</Txt>
    </>
  )
  if (!onPress) {
    return <View style={[s.modelChip, { flexDirection: dir.row }]}>{content}</View>
  }
  return (
    <PressableSurface onPress={onPress} style={[s.modelChip, { flexDirection: dir.row }]}>
      {content}
    </PressableSurface>
  )
}

// ─── New kit: action buttons ────────────────────────────────────────────────

/** Monospace accent-text action pill, 28 high. */
export function PillBtn({
  label,
  icon,
  onPress,
  accessibilityLabel,
}: {
  label: string
  icon?: IconName
  onPress?: () => void
  accessibilityLabel?: string
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <PressableSurface
      onPress={onPress}
      accessibilityLabel={accessibilityLabel ?? (typeof label === 'string' ? label : undefined)}
      style={[s.pillBtn, { flexDirection: dir.row }]}
    >
      {icon ? <Icon name={icon} size={14} color={C.accentText} /> : null}
      <Txt size={11} weight="500" mono color={C.accentText}>{label}</Txt>
    </PressableSurface>
  )
}

/** Round accent button — accent-soft by default, filled when asked. */
export function RoundBtn({
  icon,
  onPress,
  filled,
  size = 32,
  accessibilityLabel,
}: {
  icon: IconName
  onPress?: () => void
  filled?: boolean
  size?: number
  accessibilityLabel?: string
}) {
  const s = useStyles(makeS)
  return (
    <PressableSurface
      onPress={onPress}
      accessibilityLabel={accessibilityLabel}
      style={[
        s.roundBtn,
        { width: size, height: size, borderRadius: size / 2 },
        filled ? s.roundBtnFilled : s.roundBtnTint,
      ]}
    >
      <Icon name={icon} size={Math.round(size * 0.5)} color={filled ? C.onAccent : C.accentText} />
    </PressableSurface>
  )
}

/** 36 round toolbar icon button, optional red badge. */
export function IconBtn({
  name,
  onPress,
  badge,
  label,
}: {
  name: IconName
  onPress?: () => void
  badge?: boolean
  label?: string
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <PressableSurface onPress={onPress} accessibilityLabel={label} hitSlop={4} style={s.iconBtn}>
      <Icon name={name} size={21} color={C.text} />
      {badge ? (
        <View style={[s.iconBadge, { [dir.rtl ? 'left' : 'right']: 7 }]} />
      ) : null}
    </PressableSurface>
  )
}

/** 30 round play button for an audio / preview row. */
export function PlayButton({ onPress, accessibilityLabel }: { onPress: () => void; accessibilityLabel: string }) {
  const s = useStyles(makeS)
  return (
    <PressableSurface onPress={onPress} accessibilityLabel={accessibilityLabel} style={s.playBtn}>
      <Icon name="play" size={18} color={C.accentText} />
    </PressableSurface>
  )
}

// ─── New kit: cards ─────────────────────────────────────────────────────────

/** Project card — head, optional chips/subtitle, divider, foot. */
export function ProjectCard({
  lead,
  title,
  chips,
  subtitle,
  menuOnPress,
  foot,
}: {
  lead?: React.ReactNode
  title: React.ReactNode
  chips?: React.ReactNode
  subtitle?: string
  menuOnPress?: () => void
  foot?: React.ReactNode
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={s.pcard}>
      <View style={[s.pHead, { flexDirection: dir.row }]}>
        {lead}
        <View style={s.pBody}>
          {typeof title === 'string' || typeof title === 'number' ? (
            <Txt size={14.5} weight="700">{title}</Txt>
          ) : (
            title
          )}
          {chips ? <View style={[s.mChips, { flexDirection: dir.row }]}>{chips}</View> : null}
          {subtitle ? (
            <Txt size={11.5} color={C.textFaint} style={{ marginTop: 6 }}>{subtitle}</Txt>
          ) : null}
        </View>
        {menuOnPress ? (
          <PressableSurface onPress={menuOnPress} style={s.cardMenu} hitSlop={4}>
            <Icon name="ellipsis-vertical" size={18} color={C.textDim} />
          </PressableSurface>
        ) : null}
      </View>
      {foot ? <View style={[s.pFoot, { flexDirection: dir.row }]}>{foot}</View> : null}
    </View>
  )
}

/** Selectable option card. */
export function OptionCard({
  lead,
  title,
  subtitle,
  selected,
  onPress,
  end,
}: {
  lead?: React.ReactNode
  title: React.ReactNode
  subtitle?: string
  selected?: boolean
  onPress: () => void
  end?: React.ReactNode
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <PressableSurface
      onPress={onPress}
      accessibilityState={{ selected: !!selected }}
      style={[s.opt, { flexDirection: dir.row }, selected && s.optOn]}
    >
      {lead}
      <View style={s.rowBody}>
        {typeof title === 'string' || typeof title === 'number' ? (
          <Txt size={14} weight="600" color={selected ? C.accentText : C.text}>{title}</Txt>
        ) : (
          title
        )}
        {subtitle ? <Txt size={11.5} color={C.textFaint} numberOfLines={1} style={{ marginTop: 2 }}>{subtitle}</Txt> : null}
      </View>
      <View style={[s.rowEnd, { flexDirection: dir.row }]}>
        {end != null ? end : <Icon name={dir.icon.forward} size={18} color={C.textDim} />}
      </View>
    </PressableSurface>
  )
}

/** Collapsible group; animates its body height and rotates its chevron. */
export function Accordion({
  lead,
  title,
  count,
  open,
  onToggle,
  children,
}: {
  lead?: React.ReactNode
  title: React.ReactNode
  count: number
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  const reduce = useReduceMotion()
  const [contentH, setContentH] = useState(0)
  const anim = useRef(new Animated.Value(open ? 1 : 0)).current

  useEffect(() => {
    if (reduce) {
      anim.setValue(open ? 1 : 0)
      return
    }
    Animated.timing(anim, { toValue: open ? 1 : 0, duration: MOTION.menu, easing: ease(), useNativeDriver: false }).start()
  }, [open, reduce, anim])

  const height = anim.interpolate({ inputRange: [0, 1], outputRange: [0, contentH] })
  const rotate = anim.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '180deg'] })
  const onLayout = (e: LayoutChangeEvent) => setContentH(e.nativeEvent.layout.height)

  return (
    <View style={s.acc}>
      <PressableSurface
        onPress={onToggle}
        accessibilityState={{ expanded: open }}
        style={[s.accHead, { flexDirection: dir.row }]}
      >
        {lead}
        <View style={s.accTitleWrap}>
          {typeof title === 'string' || typeof title === 'number' ? (
            <Txt
              size={11.5}
              weight="600"
              color={C.text}
              style={{ letterSpacing: dir.rtl ? 0 : 1, textTransform: dir.rtl ? 'none' : 'uppercase' }}
            >
              {title}
            </Txt>
          ) : (
            title
          )}
        </View>
        <View style={s.count}>
          <Txt size={10} weight="500" mono color={C.textDim}>{count}</Txt>
        </View>
        <Animated.View style={{ transform: [{ rotate }] }}>
          <Icon name="chevron-down" size={18} color={C.textDim} />
        </Animated.View>
      </PressableSurface>
      <Animated.View style={{ height, overflow: 'hidden' }}>
        <View onLayout={onLayout} style={s.accBody}>
          {children}
        </View>
      </Animated.View>
    </View>
  )
}

/** Card nested inside an accordion body. */
export function NestedCard({
  lead,
  title,
  subtitle,
  end,
  onPress,
  accessibilityLabel,
}: {
  lead?: React.ReactNode
  title: React.ReactNode
  subtitle?: string
  end?: React.ReactNode
  onPress?: () => void
  accessibilityLabel?: string
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  const content = (
    <>
      {lead}
      <View style={s.rowBody}>
        {typeof title === 'string' || typeof title === 'number' ? (
          <Txt size={13} weight="600">{title}</Txt>
        ) : (
          title
        )}
        {subtitle ? <Txt size={11.5} color={C.textFaint} numberOfLines={1} style={{ marginTop: 2 }}>{subtitle}</Txt> : null}
      </View>
      <View style={[s.rowEnd, { flexDirection: dir.row }]}>
        {end != null ? end : <Icon name={dir.icon.forward} size={16} color={C.textDim} />}
      </View>
    </>
  )
  if (onPress) {
    return (
      <PressableSurface
        onPress={onPress}
        accessibilityLabel={accessibilityLabel}
        style={[s.nested, { flexDirection: dir.row }]}
      >
        {content}
      </PressableSurface>
    )
  }
  return <View style={[s.nested, { flexDirection: dir.row }]}>{content}</View>
}

// ─── New kit: sheet parts ───────────────────────────────────────────────────

/** Sheet title block with an optional accent link chip. */
export function SheetHeader({
  title,
  sub,
  link,
}: {
  title: string
  sub?: React.ReactNode
  link?: { label: string; icon?: IconName; onPress: () => void; accessibilityLabel?: string }
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={[s.shHead, { flexDirection: dir.row }]}>
      <View style={s.shBody}>
        <Txt size={15} weight="700">{title}</Txt>
        {sub != null ? (
          <View style={[s.shSub, { flexDirection: dir.row }]}>
            {typeof sub === 'string' || typeof sub === 'number' ? (
              <Txt size={11.5} color={C.textFaint}>{sub}</Txt>
            ) : (
              sub
            )}
          </View>
        ) : null}
      </View>
      {link ? (
        <PressableSurface
          onPress={link.onPress}
          accessibilityLabel={link.accessibilityLabel ?? link.label}
          style={[s.shLink, { flexDirection: dir.row }]}
        >
          {link.icon ? <Icon name={link.icon} size={14} color={C.accentText} /> : null}
          <Txt size={11.5} weight="500" color={C.accentText}>{link.label}</Txt>
        </PressableSurface>
      ) : null}
    </View>
  )
}

/**
 * Horizontally scrolling tab strip, 32-high tabs. Each tab is a ROW (icon
 * beside label, both vertically centred, RTL-aware) — never a column: a
 * stacked icon + label cannot fit the fixed height and spills past the border.
 */
export function SheetTabs<K extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: { key: K; label: string; icon?: IconName; accessibilityLabel?: string }[]
  value: K
  onChange: (key: K) => void
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={s.tabsWrap}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={[s.tabs, { flexDirection: dir.row }]}
      >
        {tabs.map((t) => {
          const active = t.key === value
          return (
            <PressableSurface
              key={t.key}
              onPress={() => onChange(t.key)}
              accessibilityState={{ selected: active }}
              accessibilityLabel={t.accessibilityLabel}
              style={[s.tab, { flexDirection: dir.row }, active && s.tabOn]}
            >
              {t.icon ? <Icon name={t.icon} size={15} color={active ? C.accentText : C.accent} /> : null}
              <Txt size={12} weight="500" color={active ? C.accentText : C.text}>{t.label}</Txt>
            </PressableSurface>
          )
        })}
      </ScrollView>
    </View>
  )
}

/** A row inside an info block. */
export function InfoRow({ icon, children }: { icon?: IconName; children: React.ReactNode }) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={[s.infoRow, { flexDirection: dir.row }]}>
      {icon ? (
        <View style={s.infoLead}>
          <Icon name={icon} size={15} color={C.accentText} />
        </View>
      ) : null}
      {typeof children === 'string' || typeof children === 'number' ? (
        <Txt size={11.5} color={C.text} style={{ flex: 1 }}>{children}</Txt>
      ) : (
        children
      )}
    </View>
  )
}

/** Model radio row for the picker. */
export function RadioRow({
  lead,
  title,
  subtitle,
  meta,
  selected,
  onPress,
  accessibilityLabel,
}: {
  lead?: React.ReactNode
  title: React.ReactNode
  subtitle?: string
  meta?: string
  selected?: boolean
  onPress: () => void
  accessibilityLabel?: string
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <PressableSurface
      onPress={onPress}
      accessibilityState={{ selected: !!selected }}
      accessibilityLabel={accessibilityLabel}
      style={[s.radioRow, { flexDirection: dir.row }, selected && s.radioRowOn]}
    >
      {lead}
      <View style={s.rowBody}>
        {typeof title === 'string' || typeof title === 'number' ? (
          <Txt size={13} weight="600" color={selected ? C.accentText : C.text}>{title}</Txt>
        ) : (
          title
        )}
        {subtitle ? <Txt size={10} mono color={C.textFaint} numberOfLines={1} style={{ marginTop: 2 }}>{subtitle}</Txt> : null}
      </View>
      {meta ? <Txt size={10} mono color={C.textFaint}>{meta}</Txt> : null}
      <View style={[s.radio, selected && s.radioOn]}>
        {selected ? <Icon name="check" size={12} color={C.accent} /> : null}
      </View>
    </PressableSurface>
  )
}

// ─── New kit: bars + hero ───────────────────────────────────────────────────

/** Root top bar — bare Moch logo, wordmark, right cluster. */
export function TopBar({ right }: { right?: React.ReactNode }) {
  const s = useStyles(makeS)
  const dir = useDir()
  const t = useT()
  return (
    <View style={[s.topBar, { flexDirection: dir.row }]}>
      <MochiMark size={28} />
      <Txt size={16} weight="700" style={{ letterSpacing: -0.16 }}>{t('core.wordmark')}</Txt>
      <View style={s.grow} />
      {right}
    </View>
  )
}

/** Sub-page bar — back arrow at the start, centred title, actions at the end. */
export function SubBar({
  title,
  onBack,
  right,
}: {
  title: string
  onBack: () => void
  right?: React.ReactNode
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={s.subBar}>
      <View style={[s.subBack, { [dir.rtl ? 'right' : 'left']: 2 }]}>
        <PressableSurface onPress={onBack} hitSlop={6} style={s.subBackBtn}>
          <Icon name={dir.icon.back} size={20} color={C.text} />
        </PressableSurface>
      </View>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.subTitleWrap]}>
        <Txt size={15} weight="600" numberOfLines={1}>{title}</Txt>
      </View>
      <View style={[s.subAct, { flexDirection: dir.row, [dir.rtl ? 'left' : 'right']: 2 }]}>{right}</View>
    </View>
  )
}

/** Ringed hero — three translucent accent circles behind the bare Moch logo. */
export function Hero({
  title,
  sub,
  children,
}: {
  title: string
  sub?: string[]
  children?: React.ReactNode
}) {
  const s = useStyles(makeS)
  const dir = useDir()
  return (
    <View style={s.hero}>
      <View style={s.rings}>
        <View style={[s.ring, s.ring1]} />
        <View style={[s.ring, s.ring2]} />
        <View style={[s.ring, s.ring3]} />
        <MochiMark size={50} />
      </View>
      <Txt size={16.5} weight="500" center style={{ marginTop: 6 }}>{title}</Txt>
      {sub && sub.length > 0 ? (
        <View style={[s.heroSub, { flexDirection: dir.row }]}>
          {sub.map((line, i) => (
            <React.Fragment key={`${i}-${line}`}>
              {i > 0 ? <View style={s.heroDot} /> : null}
              <Txt size={12} color={C.textFaint}>{line}</Txt>
            </React.Fragment>
          ))}
        </View>
      ) : null}
      {children}
    </View>
  )
}

// ─── Styles ─────────────────────────────────────────────────────────────────

const makeS = () =>
  StyleSheet.create({
    // text / misc
    disabled: { opacity: 0.45 },
    grow: { flex: 1, minWidth: 0 },

    // surfaces
    card: {
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: S.radiusCard,
      padding: UI.cardPad,
      marginBottom: 10,
    },
    elev: {
      backgroundColor: C.bgElev,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: UI.elevRadius,
      padding: 10,
    },
    kicker: {
      fontSize: 10.5,
      fontFamily: FF.semibold,
      letterSpacing: 1,
      color: C.textMuted,
      marginTop: 12,
      marginBottom: 6,
      marginHorizontal: 2,
    },
    divider: { height: 1, backgroundColor: C.borderSoft },

    // pills
    pill: {
      alignItems: 'center',
      gap: 4,
      alignSelf: 'flex-start',
      paddingVertical: 2,
      paddingHorizontal: 8,
      borderRadius: UI.pillRadius,
    },

    // buttons
    btnPrimary: {
      backgroundColor: C.accent,
      borderRadius: UI.buttonRadius,
      paddingHorizontal: 12,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      minHeight: 34,
    },
    btnGhost: {
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.borderStrong,
      borderRadius: UI.buttonRadius,
      paddingHorizontal: 12,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      minHeight: 34,
    },
    btnSmall: { minHeight: 28, paddingHorizontal: 10, borderRadius: 7 },
    shellBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },

    // inputs
    inputWrap: {
      width: '100%',
      backgroundColor: C.bgWell,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: UI.inputRadius,
      overflow: 'hidden',
    },
    input: {
      color: C.text,
      fontFamily: FF.regular,
      fontSize: ts(12.5),
      paddingVertical: 8,
      paddingHorizontal: 10,
      minHeight: 36,
    },
    inputMultiline: { minHeight: 64, textAlignVertical: 'top' },
    monoInput: { fontFamily: FF.mono },

    // segmented / toggle
    segWrap: {
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 10,
      padding: 3,
      gap: 2,
    },
    segItem: {
      flex: 1,
      borderRadius: 8,
      paddingVertical: 6,
      alignItems: 'center',
      justifyContent: 'center',
    },
    segItemOn: { backgroundColor: C.accentSoft, borderWidth: 1, borderColor: C.accentLine },
    toggleTrack: {
      width: 40,
      height: 24,
      borderRadius: 999,
      backgroundColor: C.border,
      justifyContent: 'center',
    },
    toggleTrackOn: { backgroundColor: C.greenTint },
    toggleKnob: { position: 'absolute', top: 3, width: 18, height: 18, borderRadius: 9 },

    // sheets
    grabber: {
      width: 36,
      height: 4,
      borderRadius: 999,
      backgroundColor: C.borderStrong,
      alignSelf: 'center',
      marginBottom: 10,
    },
    sheetCard: {
      backgroundColor: C.bgCard,
      borderTopWidth: 1,
      borderColor: C.border,
      borderTopLeftRadius: S.sheetRadius,
      borderTopRightRadius: S.sheetRadius,
      paddingTop: 10,
      paddingHorizontal: 12,
      paddingBottom: 18,
      maxHeight: '88%',
    },
    backdrop: { backgroundColor: C.scrim },

    // scroll
    scroll: { flex: 1 },
    scrollContent: { paddingTop: 10, paddingHorizontal: UI.screenPadH, paddingBottom: 18 },

    // section label
    secRow: { alignItems: 'center', gap: 7, marginTop: 16, marginBottom: 8, marginHorizontal: 6 },
    count: {
      minWidth: 18,
      height: 18,
      paddingHorizontal: 5,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 5,
      backgroundColor: C.border,
    },

    // tiles
    tile: {
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: C.accentSoft,
      flexShrink: 0,
    },

    // list rows
    list: {
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 10,
      overflow: 'hidden',
    },
    listDivider: { borderTopWidth: 1, borderTopColor: C.border },
    row: {
      alignItems: 'center',
      gap: 10,
      minHeight: S.rowMinHeight,
      paddingVertical: 6,
      paddingHorizontal: 10,
    },
    rowOn: { backgroundColor: C.accentSoft },
    rowBody: { flex: 1, minWidth: 0 },
    rowEnd: { flexShrink: 0, marginStart: 'auto', alignItems: 'center', gap: 7 },

    // chips
    dataChip: {
      alignItems: 'center',
      gap: 5,
      height: 21,
      paddingHorizontal: 7,
      borderRadius: 6,
      backgroundColor: C.border,
      alignSelf: 'flex-start',
    },
    tag: {
      alignItems: 'center',
      gap: 4,
      height: 18,
      paddingHorizontal: 6,
      borderRadius: 5,
      alignSelf: 'flex-start',
    },
    valueChip: {
      alignItems: 'center',
      gap: 5,
      height: 26,
      paddingHorizontal: 8,
      borderRadius: S.radiusChip,
      backgroundColor: C.border,
      alignSelf: 'flex-start',
    },
    filterChip: {
      alignItems: 'center',
      gap: 5,
      height: 26,
      paddingHorizontal: 8,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 8,
      backgroundColor: C.bgCard,
      alignSelf: 'flex-start',
    },
    filterChipOn: { borderColor: C.accentLine, backgroundColor: C.accentSoft },
    filterCount: {
      minWidth: 18,
      height: 18,
      paddingHorizontal: 5,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 5,
      backgroundColor: C.borderStrong,
    },
    modelChip: {
      alignItems: 'center',
      gap: 5,
      height: 28,
      maxWidth: '48%',
      paddingHorizontal: 8,
      borderRadius: S.radiusChip,
      backgroundColor: C.border,
      alignSelf: 'flex-start',
    },

    // action buttons
    pillBtn: {
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      height: 28,
      paddingHorizontal: 10,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: S.radiusChip,
      backgroundColor: C.border,
    },
    roundBtn: { alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
    roundBtnTint: { backgroundColor: C.accentSoft },
    roundBtnFilled: { backgroundColor: C.accent },
    iconBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    iconBadge: {
      position: 'absolute',
      top: 6,
      width: 7,
      height: 7,
      borderRadius: 3.5,
      backgroundColor: C.red,
    },
    playBtn: {
      width: 30,
      height: 30,
      borderRadius: 15,
      borderWidth: 1,
      borderColor: C.accentLine,
      backgroundColor: C.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },

    // cards
    pcard: {
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: S.radiusCard,
      marginBottom: 8,
      overflow: 'hidden',
    },
    pHead: { alignItems: 'flex-start', gap: 10, paddingTop: 8, paddingBottom: 6, paddingHorizontal: 10 },
    pBody: { flex: 1, minWidth: 0 },
    mChips: { flexWrap: 'wrap', gap: 5, marginTop: 5 },
    pFoot: { alignItems: 'center', gap: 7, paddingVertical: 6, paddingHorizontal: 8, borderTopWidth: 1, borderTopColor: C.border },
    cardMenu: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },

    // option / accordion
    opt: {
      alignItems: 'center',
      gap: 10,
      paddingVertical: 8,
      paddingHorizontal: 10,
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: S.radiusCard,
      marginTop: 8,
    },
    optOn: { borderColor: C.accentLine, backgroundColor: C.accentSoft },
    acc: {
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: S.radiusCard,
      overflow: 'hidden',
      marginTop: 8,
    },
    accHead: { alignItems: 'center', gap: 10, paddingVertical: 8, paddingHorizontal: 10 },
    accTitleWrap: { flex: 1, minWidth: 0 },
    accBody: { padding: 8, backgroundColor: C.bgWell, borderTopWidth: 1, borderTopColor: C.border },
    nested: {
      alignItems: 'center',
      gap: 10,
      paddingVertical: 7,
      paddingHorizontal: 8,
      backgroundColor: C.bgCard,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 8,
      marginTop: 5,
    },

    // sheet parts
    shHead: { alignItems: 'flex-start', gap: 12, marginTop: 4 },
    shBody: { flex: 1, minWidth: 0 },
    shSub: { alignItems: 'center', gap: 5, marginTop: 2 },
    shLink: {
      alignItems: 'center',
      gap: 5,
      height: 26,
      paddingHorizontal: 8,
      borderWidth: 1,
      borderColor: C.accentLine,
      borderRadius: S.radiusChip,
      backgroundColor: C.accentSoft,
    },
    tabsWrap: { borderBottomWidth: 1, borderBottomColor: C.border },
    tabs: { gap: 6, paddingTop: 10, paddingBottom: 8 },
    tab: {
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      height: 32,
      paddingHorizontal: 12,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 8,
      backgroundColor: C.bgWell,
      flexShrink: 0,
    },
    tabOn: { borderColor: C.accentLine, backgroundColor: C.accentSoft },

    // info / radio
    infoRow: {
      alignItems: 'center',
      gap: 10,
      padding: 8,
    },
    infoLead: {
      width: 24,
      height: 24,
      borderRadius: 4,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: C.border,
      flexShrink: 0,
    },
    radioRow: {
      alignItems: 'center',
      gap: 10,
      minHeight: 46,
      marginTop: 5,
      paddingVertical: 6,
      paddingHorizontal: 8,
      borderWidth: 1,
      borderColor: C.border,
      borderRadius: 10,
      backgroundColor: C.bgRaised,
    },
    radioRowOn: { borderColor: C.accentLine, backgroundColor: C.accentSoft },
    radio: {
      width: 16,
      height: 16,
      borderRadius: 8,
      borderWidth: 1.5,
      borderColor: C.borderStrong,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    radioOn: { borderColor: C.accent },

    // bars
    topBar: { alignItems: 'center', gap: 8, height: 46, paddingStart: 12, paddingEnd: 4 },
    subBar: { height: 46, justifyContent: 'center' },
    subBack: { position: 'absolute', top: 1 },
    subBackBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
    subTitleWrap: { alignItems: 'center', justifyContent: 'center' },
    subAct: { position: 'absolute', top: 1, alignItems: 'center', gap: 2 },

    // hero
    hero: { alignItems: 'center', paddingTop: 56 },
    rings: { width: 140, height: 140, alignItems: 'center', justifyContent: 'center' },
    ring: { position: 'absolute', borderRadius: 999, backgroundColor: C.accent },
    ring1: { top: 14, left: 14, right: 14, bottom: 14, opacity: 0.12 },
    ring2: { top: 2, left: 2, right: 2, bottom: 2, opacity: 0.06 },
    ring3: { top: -8, left: -8, right: -8, bottom: -8, opacity: 0.03 },
    heroSub: { alignItems: 'center', gap: 7, marginTop: 8 },
    heroDot: { width: 3, height: 3, borderRadius: 1.5, backgroundColor: C.textMuted },
  })
