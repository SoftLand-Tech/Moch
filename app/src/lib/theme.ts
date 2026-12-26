/**
 * Design tokens + theme system.
 *
 * Six themes ship: `mocheme` (default — Mochi's palette and the mochi shape
 * language), `relay` (the classic cyan-on-teal palette), and four Mochi flavor
 * themes derived from `mochi-profiles/` (`matcha`, `sakura`, `espresso`, and
 * the light `cream` theme).
 *
 * NAMING: Mochi is the assistant, Moch is the app, Mocheme is the theme.
 *
 * HOW SWITCHING WORKS: `C` (colors) and `S` (shape/string tokens) are MUTATED
 * in place by `applyTheme`. Styles must therefore never be snapshotted at
 * module scope — every screen builds its StyleSheet through `useStyles`, which
 * subscribes the component to `themeVersion` and re-runs the factory on
 * switches, so a theme change restyles the whole running app without a
 * reload. Components that branch on shapes at render time use `useShape`.
 *
 * Palette notes (mocheme): extracted from Mochi — cream body #F8EFE5, visor
 * navy #2B283B, sprout orange #F79236, blush #FA9B6A. Surfaces derive from
 * the visor navy kept near-black, the sprout orange is the single accent
 * reserved for primary actions, and every neutral is hue-locked to the navy
 * band. Anything sitting on the accent uses `onAccent` — dark ink — because
 * white fails contrast (2.3:1) on this lightness of orange. The user's bubble
 * is Mochi's cream with visor-navy ink (`userText`).
 *
 * Palette notes (relay): brand cyan #39CADB on dark teal #0E181B, neutrals
 * hue-locked to the same 186–194° band.
 */
import { useMemo } from 'react'
import { atom } from 'nanostores'
import { useStore } from '@nanostores/react'
import AsyncStorage from '@react-native-async-storage/async-storage'

export type ThemeId = 'mocheme' | 'relay' | 'matcha' | 'sakura' | 'espresso' | 'cream'

export const THEME_IDS: readonly ThemeId[] = [
  'mocheme',
  'relay',
  'matcha',
  'sakura',
  'espresso',
  'cream',
]

function isThemeId(v: unknown): v is ThemeId {
  return typeof v === 'string' && (THEME_IDS as readonly string[]).includes(v)
}

export interface Palette {
  // Surfaces
  bg: string
  bgCard: string
  bgElev: string
  /** Raised surface one step above a card — sheet rows, your chat messages. */
  bgRaised: string
  bgHover: string
  /** Sunken surface — inputs, keycaps, accordion bodies. */
  bgWell: string
  inputBg: string
  scrim: string

  // Text
  text: string
  textDim: string
  /** Section labels and the quietest chrome. */
  textMuted: string
  textFaint: string

  // Accent — reserved for primary actions. `onAccent` is the ink that sits on it.
  accent: string
  accentDark: string
  onAccent: string
  /** Accent ink on a tinted surface (accent text, mono action pills). */
  accentText: string
  /** Selection outline drawn over an accent-soft fill. */
  accentLine: string

  // Status
  green: string
  greenSoft: string
  red: string
  amber: string

  // Derived soft tints — translucent washes (12% of the parent ink);
  // accentSoft doubles as the code_inline background so cards and chat prose
  // render inline code identically. No component hardcodes an rgba of a token.
  accentSoft: string
  redSoft: string
  amberSoft: string
  greenTint: string

  border: string
  borderSoft: string
  /** Stronger hairline — radio outlines, slider tracks. */
  borderStrong: string

  // Messages — the assistant is unboxed (relay) or a soft blob card
  // (mocheme); the user sits in a bubble whose ink is `userText`.
  userBubble: string
  userText: string
  assistantBubble: string

  // Mochi accents — blush warms the thinking dots and swatches; thinkBorder
  // outlines the dashed thinking pill (transparent = no outline, relay);
  // btnTint washes the composer's round buttons (transparent = plain, relay).
  blush: string
  /** Category colours — lavender, blush, cyan. Decorative tints only. */
  lav: string
  cyan: string
  thinkBorder: string
  btnTint: string
}

export interface Shape {
  /** Leading icon tile — sm/md/lg are 24/28/32 at radius 5. */
  tileSize: number
  tileRadius: number
  /** Minimum height of a list row. */
  rowMinHeight: number
  /** Radius of a bottom sheet's top corners. */
  sheetRadius: number
  radiusCard: number
  radiusBubble: number
  /** The user bubble's bottom-right corner — the speech-bubble tail. */
  radiusBubbleTail: number
  radiusComposer: number
  radiusChip: number
  composerBorder: number
  sendSize: number
  /** Assistant replies sit in a soft card instead of running unboxed. */
  assistantCard: boolean
  /** A small Mochi avatar hangs beside every assistant reply. */
  assistantAvatar: boolean
  /** The top bar becomes a floating rounded tray. */
  trayHeader: boolean
  /** The thinking pill gets its dashed outline. */
  dashedThinking: boolean
  /** The drawer panel gets a rounded right cap. */
  drawerRoundedCap: boolean
  /** The header model chip washes with accentSoft. */
  modelChipTint: boolean
  /** UI glyphs come from the Lucide set (assets/lucide/) when on; off falls
   *  back to Ionicons. Both built-in themes keep it on. */
  mochiIcons: boolean
  askPlaceholder: string
}

const MOHEME_PALETTE: Palette = {
  // Surfaces — hue-matched to Mochi's visor navy, kept near-black.
  bg: '#0C0A18',
  bgCard: '#181528',
  bgElev: '#211D33',
  bgRaised: '#211D33',
  bgHover: '#2A2540',
  bgWell: '#0F0D1C',
  inputBg: '#0F0D1C',
  scrim: 'rgba(0,0,0,0.55)',

  // Text
  text: '#F7F5FC',
  textDim: '#B4B1C4',
  textMuted: '#726D8E',
  textFaint: '#8E89A8',

  // Accent — Mochi's sprout orange.
  accent: '#F79236',
  accentDark: '#C56F1F',
  onAccent: '#2E1A08',
  accentText: '#FFB770',
  accentLine: 'rgba(247,146,54,.5)',

  // Status
  green: '#10A37F',
  greenSoft: '#4ADE80',
  red: '#FF5A5A',
  amber: '#F5A524',

  accentSoft: 'rgba(247,146,54,.12)',
  redSoft: 'rgba(255,90,90,0.12)',
  amberSoft: 'rgba(245,165,36,0.12)',
  greenTint: 'rgba(74,222,128,0.12)',

  border: 'rgba(248,239,229,.08)',
  borderSoft: 'rgba(248,239,229,.06)',
  borderStrong: 'rgba(248,239,229,.15)',

  userBubble: '#211D33',
  userText: '#F7F5FC',
  assistantBubble: 'transparent',

  blush: '#FA9B6A',
  lav: '#B4AEDE',
  cyan: '#5CD6E6',
  thinkBorder: 'rgba(248,239,229,0.25)',
  btnTint: 'rgba(248,239,229,0.06)',
}

const RELAY_PALETTE: Palette = {
  // Surfaces — hue-matched to the logo cyan, kept near-black.
  bg: '#050C0F',
  bgCard: '#101B20',
  bgElev: '#18262C',
  bgRaised: '#18262C',
  bgHover: '#22353B',
  bgWell: '#070E11',
  inputBg: '#070E11',
  scrim: 'rgba(0,0,0,0.55)',

  // Text
  text: '#F4FAFB',
  textDim: '#B9C9CC',
  textMuted: '#6C8084',
  textFaint: '#86999D',

  // Accent — the Relay logo cyan.
  accent: '#39CADB',
  accentDark: '#2795A3',
  onAccent: '#052529',
  accentText: '#8FE9F4',
  accentLine: 'rgba(57,202,219,.5)',

  // Status
  green: '#10A37F',
  greenSoft: '#4ADE80',
  red: '#FF5A5A',
  amber: '#F5A524',

  accentSoft: 'rgba(57,202,219,.12)',
  redSoft: 'rgba(255,90,90,0.12)',
  amberSoft: 'rgba(245,165,36,0.12)',
  greenTint: 'rgba(74,222,128,0.12)',

  border: 'rgba(230,250,252,.08)',
  borderSoft: 'rgba(230,250,252,.06)',
  borderStrong: 'rgba(230,250,252,.15)',

  userBubble: '#18262C',
  userText: '#F4FAFB',
  assistantBubble: 'transparent',

  blush: '#F0A88A',
  lav: '#9FB8C6',
  cyan: '#39CADB',
  thinkBorder: 'transparent',
  btnTint: 'transparent',
}

// Derived from mochi-profiles/02-mocha.svg — deep moss + soft matcha mint.
const MATCHA_PALETTE: Palette = {
  bg: '#0B120E',
  bgCard: '#14201A',
  bgElev: '#1C2C24',
  bgRaised: '#1C2C24',
  bgHover: '#253A30',
  bgWell: '#0D1611',
  inputBg: '#0D1611',
  scrim: 'rgba(0,0,0,0.55)',

  text: '#F4FAEE',
  textDim: '#B6CBBF',
  textMuted: '#7B9486',
  textFaint: '#91AB9C',

  accent: '#74C69D',
  accentDark: '#40916C',
  onAccent: '#0C2117',
  accentText: '#95D5B2',
  accentLine: 'rgba(116,198,157,.5)',

  green: '#10A37F',
  greenSoft: '#4ADE80',
  red: '#FF6B6B',
  amber: '#F4A261',

  accentSoft: 'rgba(116,198,157,.12)',
  redSoft: 'rgba(255,107,107,0.12)',
  amberSoft: 'rgba(244,162,97,0.12)',
  greenTint: 'rgba(74,222,128,0.12)',

  border: 'rgba(244,250,238,.09)',
  borderSoft: 'rgba(244,250,238,.06)',
  borderStrong: 'rgba(244,250,238,.16)',

  userBubble: '#1C2C24',
  userText: '#F4FAEE',
  assistantBubble: 'transparent',

  blush: '#F4A261',
  lav: '#A8C9B8',
  cyan: '#52B788',
  thinkBorder: 'rgba(244,250,238,0.25)',
  btnTint: 'rgba(244,250,238,0.06)',
}

// Derived from mochi-profiles/01-moko.svg — plum twilight + sakura blossom.
const SAKURA_PALETTE: Palette = {
  bg: '#130A14',
  bgCard: '#201122',
  bgElev: '#2B182E',
  bgRaised: '#2B182E',
  bgHover: '#38203B',
  bgWell: '#160C18',
  inputBg: '#160C18',
  scrim: 'rgba(0,0,0,0.55)',

  text: '#FFF5F8',
  textDim: '#D4BAC5',
  textMuted: '#987A88',
  textFaint: '#B091A0',

  accent: '#F8A5C2',
  accentDark: '#C95B7E',
  onAccent: '#2E1020',
  accentText: '#FFC2D8',
  accentLine: 'rgba(248,165,194,.5)',

  green: '#10A37F',
  greenSoft: '#4ADE80',
  red: '#FF6B7A',
  amber: '#F5A524',

  accentSoft: 'rgba(248,165,194,.12)',
  redSoft: 'rgba(255,107,122,0.12)',
  amberSoft: 'rgba(245,165,36,0.12)',
  greenTint: 'rgba(74,222,128,0.12)',

  border: 'rgba(255,245,248,.09)',
  borderSoft: 'rgba(255,245,248,.06)',
  borderStrong: 'rgba(255,245,248,.16)',

  userBubble: '#2B182E',
  userText: '#FFF5F8',
  assistantBubble: 'transparent',

  blush: '#F8A5C2',
  lav: '#C9A7EB',
  cyan: '#74C69D',
  thinkBorder: 'rgba(255,245,248,0.25)',
  btnTint: 'rgba(255,245,248,0.06)',
}

// Derived from mochi-profiles/10-morin.svg — dark roast + warm crema amber.
const ESPRESSO_PALETTE: Palette = {
  bg: '#110A06',
  bgCard: '#1D120C',
  bgElev: '#291A12',
  bgRaised: '#291A12',
  bgHover: '#362319',
  bgWell: '#140C08',
  inputBg: '#140C08',
  scrim: 'rgba(0,0,0,0.55)',

  text: '#FFFBEB',
  textDim: '#D1BEA8',
  textMuted: '#99816A',
  textFaint: '#B1987F',

  accent: '#F59E0B',
  accentDark: '#B45309',
  onAccent: '#2A1302',
  accentText: '#FCD34D',
  accentLine: 'rgba(245,158,11,.5)',

  green: '#10A37F',
  greenSoft: '#4ADE80',
  red: '#FF6B5A',
  amber: '#FBBF24',

  accentSoft: 'rgba(245,158,11,.12)',
  redSoft: 'rgba(255,107,90,0.12)',
  amberSoft: 'rgba(251,191,36,0.12)',
  greenTint: 'rgba(74,222,128,0.12)',

  border: 'rgba(255,251,235,.09)',
  borderSoft: 'rgba(255,251,235,.06)',
  borderStrong: 'rgba(255,251,235,.16)',

  userBubble: '#291A12',
  userText: '#FFFBEB',
  assistantBubble: 'transparent',

  blush: '#F97316',
  lav: '#C8B09A',
  cyan: '#5EEAD4',
  thinkBorder: 'rgba(255,251,235,0.25)',
  btnTint: 'rgba(255,251,235,0.06)',
}

// Cream Daylight — Mochi's cream body (#F8EFE5) with high-contrast visor-navy ink.
const CREAM_PALETTE: Palette = {
  bg: '#F8EFE5',
  bgCard: '#FFFDFB',
  bgElev: '#F2E6D9',
  bgRaised: '#EDE0D2',
  bgHover: '#E5D6C6',
  bgWell: '#EFE3D6',
  inputBg: '#FFFDFB',
  scrim: 'rgba(33,31,45,0.45)',

  text: '#211F2D',
  textDim: '#4A455E',
  textMuted: '#66607C',
  textFaint: '#5E5873',

  accent: '#F79236',
  accentDark: '#C56F1F',
  onAccent: '#231304',
  accentText: '#9E4706',
  accentLine: 'rgba(197,111,31,0.5)',

  // Cream is a light theme: the status hues are darkened from the dark-theme
  // values so they clear WCAG AA (>=4.5:1) both on the plain canvas and on
  // their own 12% soft washes composited over the canvas. The soft rgba triplets
  // below are hue-locked to these foregrounds.
  green: '#086B52',
  greenSoft: '#166534',
  red: '#B91C1C',
  amber: '#92400E',

  accentSoft: 'rgba(247,146,54,0.16)',
  redSoft: 'rgba(185,28,28,0.12)',
  amberSoft: 'rgba(146,64,14,0.12)',
  greenTint: 'rgba(8,107,82,0.12)',

  border: 'rgba(43,40,59,0.12)',
  borderSoft: 'rgba(43,40,59,0.08)',
  borderStrong: 'rgba(43,40,59,0.22)',

  userBubble: '#EADCCB',
  userText: '#211F2D',
  assistantBubble: 'transparent',

  blush: '#C85A2B',
  lav: '#5E548E',
  cyan: '#0E7490',
  thinkBorder: 'rgba(43,40,59,0.22)',
  btnTint: 'rgba(43,40,59,0.06)',
}

const MOHEME_SHAPE: Shape = {
  tileSize: 28,
  tileRadius: 5,
  rowMinHeight: 42,
  sheetRadius: 18,
  radiusCard: 12,
  radiusBubble: 12,
  radiusBubbleTail: 4,
  radiusComposer: 18,
  radiusChip: 7,
  composerBorder: 1.5,
  sendSize: 28,
  assistantCard: false,
  assistantAvatar: true,
  trayHeader: false,
  dashedThinking: false,
  drawerRoundedCap: false,
  modelChipTint: true,
  mochiIcons: true,
  askPlaceholder: 'Ask Mochi or enter a command…',
}

const RELAY_SHAPE: Shape = {
  tileSize: 28,
  tileRadius: 5,
  rowMinHeight: 42,
  sheetRadius: 18,
  radiusCard: 12,
  radiusBubble: 12,
  radiusBubbleTail: 4,
  radiusComposer: 18,
  radiusChip: 7,
  composerBorder: 1,
  sendSize: 28,
  assistantCard: false,
  assistantAvatar: true,
  trayHeader: false,
  dashedThinking: false,
  drawerRoundedCap: false,
  modelChipTint: true,
  mochiIcons: true,
  askPlaceholder: 'Ask Mochi or enter a command…',
}

export const PALETTES: Record<ThemeId, Palette> = {
  mocheme: MOHEME_PALETTE,
  relay: RELAY_PALETTE,
  matcha: MATCHA_PALETTE,
  sakura: SAKURA_PALETTE,
  espresso: ESPRESSO_PALETTE,
  cream: CREAM_PALETTE,
}
const SHAPES: Record<ThemeId, Shape> = {
  mocheme: MOHEME_SHAPE,
  relay: RELAY_SHAPE,
  matcha: MOHEME_SHAPE,
  sakura: MOHEME_SHAPE,
  espresso: MOHEME_SHAPE,
  cream: MOHEME_SHAPE,
}

/** Live token objects — mutated in place by applyTheme, read by style factories. */
export const C = { ...MOHEME_PALETTE }
export const S = { ...MOHEME_SHAPE }

/** Bumps on every switch; useStyles subscribes to it. */
export const themeVersion = atom(0)
export const themeId = atom<ThemeId>('mocheme')

/** Relative luminance (WCAG) of a 6-digit hex color, 0 (black) … 1 (white). */
export function hexLuminance(hex: string): number {
  const clean = hex.replace('#', '')
  const channels = [0, 2, 4].map((i) => {
    const c = parseInt(clean.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

/**
 * Whether a palette is a light surface (dark ink on a bright canvas). Derived
 * from the background luminance rather than a hardcoded id list, so any future
 * light flavor is handled automatically. Cream is the only light theme today.
 */
export function isLightPalette(p: Palette): boolean {
  return hexLuminance(p.bg) > 0.5
}

/**
 * expo-status-bar style for the active theme: light icons on dark canvases,
 * dark icons on light canvases. The root layout and error boundary use this so
 * Cream's #F8EFE5 canvas does not get near-invisible white status icons.
 */
export function statusBarStyleFor(id: ThemeId): 'light' | 'dark' {
  return isLightPalette(PALETTES[id]) ? 'dark' : 'light'
}

/** Reactive status-bar style for the live theme; subscribes to switches. */
export function useStatusBarStyle(): 'light' | 'dark' {
  const id = useStore(themeId)
  useStore(themeVersion)
  return statusBarStyleFor(id)
}

/** Apply a theme to the live tokens. Screens restyle via useStyles. */
export function applyTheme(id: ThemeId) {
  Object.assign(C, PALETTES[id])
  Object.assign(S, SHAPES[id])
  themeId.set(id)
  themeVersion.set(themeVersion.get() + 1)
}

const THEME_KEY = 'hermes.theme.v1'

/** Restore the saved theme (default: Mocheme). Call once at startup. */
export async function loadTheme() {
  try {
    const saved = await AsyncStorage.getItem(THEME_KEY)
    if (isThemeId(saved)) applyTheme(saved)
  } catch {
    // Storage failure keeps the default.
  }
}

/** Switch and persist the theme. */
export async function setTheme(id: ThemeId) {
  try {
    await AsyncStorage.setItem(THEME_KEY, id)
  } catch {
    // Apply anyway for this run.
  }
  applyTheme(id)
}

/**
 * Build a component's styles from the live tokens and restyle it on theme
 * switches. The factory must read C/S (not closed-over constants):
 *
 *   const makeS = () => StyleSheet.create({ box: { backgroundColor: C.bgCard } })
 *   function MyComponent() {
 *     const s = useStyles(makeS)
 *     ...
 *   }
 */
export function useStyles<T>(make: () => T): T {
  const v = useStore(themeVersion)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => make(), [v])
}

/** Shape/string tokens for render-time branchings (avatar, cards, labels). */
export function useShape(): Shape {
  useStore(themeVersion)
  return S
}

/** The Appearance picker's entries. */
export const THEME_OPTIONS: { id: ThemeId; name: string; desc: string; swatches: string[] }[] = [
  {
    id: 'mocheme',
    name: 'Mocheme',
    desc: "Mochi's palette + cute mochi shapes",
    swatches: [MOHEME_PALETTE.bg, MOHEME_PALETTE.accent, MOHEME_PALETTE.userBubble, MOHEME_PALETTE.blush],
  },
  {
    id: 'relay',
    name: 'Relay',
    desc: 'The classic cyan-on-teal look',
    swatches: [RELAY_PALETTE.bg, RELAY_PALETTE.accent, RELAY_PALETTE.userBubble, RELAY_PALETTE.bgElev],
  },
  {
    id: 'matcha',
    name: 'Matcha Mocha',
    desc: 'Mossy green calm with mint highlights',
    swatches: [MATCHA_PALETTE.bg, MATCHA_PALETTE.accent, MATCHA_PALETTE.userBubble, MATCHA_PALETTE.blush],
  },
  {
    id: 'sakura',
    name: 'Sakura Moko',
    desc: 'Plum twilight with blossom pink accents',
    swatches: [SAKURA_PALETTE.bg, SAKURA_PALETTE.accent, SAKURA_PALETTE.userBubble, SAKURA_PALETTE.lav],
  },
  {
    id: 'espresso',
    name: 'Espresso Morin',
    desc: 'Dark roast warmth with crema amber',
    swatches: [ESPRESSO_PALETTE.bg, ESPRESSO_PALETTE.accent, ESPRESSO_PALETTE.userBubble, ESPRESSO_PALETTE.blush],
  },
  {
    id: 'cream',
    name: 'Cream Daylight',
    desc: 'Light cream canvas with visor-navy ink',
    swatches: [CREAM_PALETTE.bg, CREAM_PALETTE.accent, CREAM_PALETTE.userBubble, CREAM_PALETTE.text],
  },
]

export const FONT = { regular: '400', medium: '500', bold: '700' } as const

/**
 * Named static font families (loaded in app/_layout.tsx). Set `fontFamily`
 * only — with static fonts also setting `fontWeight` makes Android synthesise
 * a second bold.
 */
export const FF = {
  regular: 'Inter_400Regular',
  medium: 'Inter_500Medium',
  semibold: 'Inter_600SemiBold',
  bold: 'Inter_700Bold',
  mono: 'JetBrainsMono_400Regular',
  monoMedium: 'JetBrainsMono_500Medium',
} as const

/** Motion durations (ms). Press is `fast`; menus/sheets enter in `menu`–`enter`. */
export const MOTION = { fast: 160, menu: 220, enter: 320 } as const

/** The one easing curve for entering surfaces and press returns. */
/**
 * The one easing curve, created on first use. `Easing.bezier` is evaluated
 * lazily so this module — imported by every route — does not depend on
 * `react-native` exposing `Easing` at import time (the route-import harness
 * stubs the module, and a device with a partial RN surface must still boot).
 */
let easeCache: ((t: number) => number) | null = null
export function ease(): (t: number) => number {
  if (!easeCache) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Easing } = require('react-native') as typeof import('react-native')
    easeCache = Easing.bezier(0.22, 1, 0.36, 1)
  }
  return easeCache
}

/** ChatGPT-style pill. `size` is the pill height; radius is always half of it. */
export function pill(height: number) {
  return { borderRadius: height / 2, minHeight: height }
}
