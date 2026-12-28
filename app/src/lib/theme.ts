/**
 * Design tokens + dynamic theme system.
 *
 * Two original themes ship as builtins: `mocheme` (default — Mochi's palette
 * and the mochi shape language) and `relay` (the classic cyan-on-teal palette
 * with the flat ChatGPT shapes this app shipped with). A starter gallery of
 * additional builtin themes (including a light theme and a true-black OLED
 * theme) lives in `BUILTIN_THEMES`, together with four Mochi flavor themes
 * derived from `mochi-profiles/` (`matcha`, `sakura`, `espresso`, and the light
 * `cream` theme). Users/agents can author more themes that live in the
 * on-device theme library.
 *
 * NAMING: Mochi is the assistant, Moch is the app, Mocheme is the theme.
 *
 * HOW SWITCHING WORKS: `C` (colors) and `S` (shape/string tokens) are MUTATED
 * in place by `applyResolvedTheme` / `applyTheme`. Styles must therefore never
 * be snapshotted at module scope — every screen builds its StyleSheet through
 * `useStyles`, which subscribes the component to `themeVersion` and re-runs
 * the factory on switches, so a theme change restyles the whole running app
 * without a reload. Components that branch on shapes at render time use
 * `useShape`.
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

export type ThemeId = string
export type ThemeAppearance = 'dark' | 'light'
export type ThemeStatus = 'published' | 'saved' | 'draft'

export type WallpaperPresetId = 'aurora' | 'sunrise' | 'forest' | 'dusk' | 'ocean' | 'paper'

export type ThemeWallpaper =
  | { kind: 'none' }
  | { kind: 'preset'; preset: WallpaperPresetId; shade?: number; opacity?: number }
  | { kind: 'image'; source: string; shade?: number; opacity?: number }

export interface ThemeFonts {
  /** Bundled id ('inter' | 'lora' | 'space-grotesk' | 'jetbrains-mono' | 'fira-code') or 'custom:fonts/<file>.ttf|otf'. */
  body: string
  /** Same vocabulary as body; commonly 'jetbrains-mono' | 'fira-code' | custom. */
  mono: string
  /** Global type scale 0.85..1.25 (default 1). Applied by Txt in ui.tsx. */
  scale: number
}

export interface ThemeIcons {
  /** 'lucide' | 'ionicons' | 'custom:icons/<folderName>' */
  pack: string
}

export const WALLPAPER_PRESET_IDS: WallpaperPresetId[] = [
  'aurora',
  'sunrise',
  'forest',
  'dusk',
  'ocean',
  'paper',
]

export const BUNDLED_BODY_FONT_IDS = ['inter', 'lora', 'space-grotesk'] as const
export const BUNDLED_MONO_FONT_IDS = ['jetbrains-mono', 'fira-code'] as const
export const BUNDLED_FONT_IDS = [
  'inter',
  'lora',
  'space-grotesk',
  'jetbrains-mono',
  'fira-code',
] as const

export const FONT_SCALE_MIN = 0.85
export const FONT_SCALE_MAX = 1.25
export const WALLPAPER_DEFAULT_SHADE = 0.35
export const WALLPAPER_DEFAULT_OPACITY = 1
export const WALLPAPER_SHADE_MIN = 0
export const WALLPAPER_SHADE_MAX = 0.9
export const WALLPAPER_OPACITY_MIN = 0
export const WALLPAPER_OPACITY_MAX = 1

export const DEFAULT_THEME_FONTS: ThemeFonts = {
  body: 'inter',
  mono: 'jetbrains-mono',
  scale: 1,
}

export const DEFAULT_THEME_WALLPAPER: ThemeWallpaper = { kind: 'none' }

export const DEFAULT_THEME_ICONS: ThemeIcons = { pack: 'lucide' }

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

  // Expanded theme tokens — shadows, overlay scrims, status borders, danger
  // ink and the terminal surface all flow through the active theme.
  shadow: string
  scrimSoft: string
  scrimModal: string
  amberBorder: string
  greenBorder: string
  redBorder: string
  onDanger: string
  terminalBg: string
  terminalBorder: string
  terminalHairline: string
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

export interface ThemeDefinition {
  schemaVersion: 1
  id: string
  name: string
  description?: string
  author?: string
  tags?: string[]
  appearance: ThemeAppearance
  status: ThemeStatus
  basedOn?: string
  /** Zero-init/hidden filler tokens omitted; resolveTheme fills them. */
  colors: Partial<Palette>
  shapes?: Partial<Shape>
  fonts?: Partial<ThemeFonts>
  wallpaper?: ThemeWallpaper
  icons?: Partial<ThemeIcons>
  builtin?: boolean
  /** True on user-library overrides of shipped builtins (same id). */
  overridden?: boolean
  createdAt?: number
  updatedAt?: number
  version?: number
}

export interface ResolvedTheme {
  definition: ThemeDefinition
  colors: Palette
  shapes: Shape
  fonts: ThemeFonts
  wallpaper: ThemeWallpaper
  icons: ThemeIcons
}

export interface ThemeStylePreset {
  id: string
  name: string
  description: string
  appearance: ThemeAppearance
  colors: Partial<Palette>
  shapes?: Partial<Shape>
  fonts?: Partial<ThemeFonts>
  wallpaper?: ThemeWallpaper
  icons?: Partial<ThemeIcons>
  tags?: string[]
}

export interface ThemeNudge {
  warmer?: number
  cooler?: number
  lighter?: number
  darker?: number
  softer?: number
  more_contrast?: number
  calmer?: number
  bigger_type?: number
}

export interface ThemeDraftSession {
  id: string
  name: string
  description?: string
  author?: string
  tags?: string[]
  appearance: ThemeAppearance
  basedOn?: string
  /** Existing user-library or builtin theme id being edited in place (undefined for a genuinely new draft). */
  editingId?: string
  /** Original status of `editingId` (published | saved | draft). */
  editingStatus?: ThemeStatus
  colors: Partial<Palette>
  shapes: Partial<Shape>
  fonts: ThemeFonts
  wallpaper: ThemeWallpaper
  icons: ThemeIcons
  revision: number
  history: Array<{
    colors: Partial<Palette>
    shapes: Partial<Shape>
    fonts: ThemeFonts
    wallpaper: ThemeWallpaper
    icons: ThemeIcons
    appearance: ThemeAppearance
    name: string
    description?: string
    author?: string
    tags?: string[]
  }>
  cursor: number
  previousActiveId: string
  createdAt: number
  updatedAt: number
}

export interface ContrastPair {
  label: string
  fg: string
  bg: string
  ratio: number | null
  aa: boolean
  aaa: boolean
}

export interface ContrastReport {
  pairs: ContrastPair[]
  warnings: string[]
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

  shadow: '#000000',
  scrimSoft: 'rgba(0,0,0,0.28)',
  scrimModal: 'rgba(0,0,0,0.62)',
  amberBorder: 'rgba(245,165,36,0.35)',
  greenBorder: 'rgba(74,222,128,0.3)',
  redBorder: 'rgba(255,90,90,0.35)',
  onDanger: '#FFFFFF',
  terminalBg: '#050807',
  terminalBorder: 'rgba(127,199,154,0.42)',
  terminalHairline: 'rgba(127,199,154,0.14)',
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

  shadow: '#000000',
  scrimSoft: 'rgba(0,0,0,0.28)',
  scrimModal: 'rgba(0,0,0,0.62)',
  amberBorder: 'rgba(245,165,36,0.35)',
  greenBorder: 'rgba(74,222,128,0.3)',
  redBorder: 'rgba(255,90,90,0.35)',
  onDanger: '#FFFFFF',
  terminalBg: '#050807',
  terminalBorder: 'rgba(127,199,154,0.42)',
  terminalHairline: 'rgba(127,199,154,0.14)',
}

// Derived from mochi-profiles/02-mocha.svg — deep moss + soft matcha mint.
const MATCHA_PALETTE: Partial<Palette> = {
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
const SAKURA_PALETTE: Partial<Palette> = {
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
const ESPRESSO_PALETTE: Partial<Palette> = {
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
const CREAM_PALETTE: Partial<Palette> = {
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

const DAYLIGHT_PALETTE: Palette = {
  bg: '#F8F5EF',
  bgCard: '#FFFFFF',
  bgElev: '#FFFFFF',
  bgRaised: '#FFFFFF',
  bgHover: '#EFEAE2',
  bgWell: '#EFEAE2',
  inputBg: '#FFFFFF',
  scrim: 'rgba(20,16,10,0.35)',

  text: '#1C1A22',
  textDim: '#4E4A5C',
  textMuted: '#6B6678',
  textFaint: '#5E5A6E',

  accent: '#C2540D',
  accentDark: '#96400A',
  onAccent: '#FFFFFF',
  accentText: '#9A3D08',
  accentLine: 'rgba(194,84,13,.45)',

  green: '#15803D',
  greenSoft: '#16A34A',
  red: '#C81E1E',
  amber: '#B45309',

  accentSoft: 'rgba(194,84,13,.12)',
  redSoft: 'rgba(200,30,30,.12)',
  amberSoft: 'rgba(180,83,9,.12)',
  greenTint: 'rgba(22,163,74,.12)',

  border: 'rgba(28,26,34,.12)',
  borderSoft: 'rgba(28,26,34,.07)',
  borderStrong: 'rgba(28,26,34,.22)',

  userBubble: '#FFE7D4',
  userText: '#3A2412',
  assistantBubble: 'transparent',

  blush: '#E58A6A',
  lav: '#7C74C9',
  cyan: '#0E9BB5',
  thinkBorder: 'rgba(28,26,34,0.25)',
  btnTint: 'rgba(28,26,34,0.06)',

  shadow: '#000000',
  scrimSoft: 'rgba(20,16,10,0.28)',
  scrimModal: 'rgba(20,16,10,0.45)',
  amberBorder: 'rgba(180,83,9,0.35)',
  greenBorder: 'rgba(22,163,74,0.3)',
  redBorder: 'rgba(200,30,30,0.35)',
  onDanger: '#FFFFFF',
  terminalBg: '#050807',
  terminalBorder: 'rgba(22,163,74,0.42)',
  terminalHairline: 'rgba(22,163,74,0.14)',
}

const DAYLIGHT_SHAPE: Shape = {
  tileSize: 28,
  tileRadius: 10,
  rowMinHeight: 46,
  sheetRadius: 22,
  radiusCard: 16,
  radiusBubble: 16,
  radiusBubbleTail: 6,
  radiusComposer: 22,
  radiusChip: 10,
  composerBorder: 1.5,
  sendSize: 30,
  assistantCard: true,
  assistantAvatar: true,
  trayHeader: true,
  dashedThinking: true,
  drawerRoundedCap: true,
  modelChipTint: true,
  mochiIcons: true,
  askPlaceholder: 'Ask Mochi or enter a command…',
}

const OLED_PALETTE: Palette = {
  bg: '#000000',
  bgCard: '#0A0A0A',
  bgElev: '#111111',
  bgRaised: '#111111',
  bgHover: '#1A1A1A',
  bgWell: '#000000',
  inputBg: '#050505',
  scrim: 'rgba(0,0,0,0.70)',

  text: '#FFFFFF',
  textDim: '#C8C8C8',
  textMuted: '#8A8A8A',
  textFaint: '#9A9A9A',

  accent: '#4DA3FF',
  accentDark: '#2F7FD8',
  onAccent: '#001A33',
  accentText: '#8CC4FF',
  accentLine: 'rgba(77,163,255,.5)',

  green: '#22C55E',
  greenSoft: '#4ADE80',
  red: '#FF5C5C',
  amber: '#F5A524',

  accentSoft: 'rgba(77,163,255,.12)',
  redSoft: 'rgba(255,92,92,0.12)',
  amberSoft: 'rgba(245,165,36,0.12)',
  greenTint: 'rgba(74,222,128,0.12)',

  border: 'rgba(255,255,255,.08)',
  borderSoft: 'rgba(255,255,255,.06)',
  borderStrong: 'rgba(255,255,255,.15)',

  userBubble: '#141414',
  userText: '#FFFFFF',
  assistantBubble: 'transparent',

  blush: '#FF8FA3',
  lav: '#A5A0FF',
  cyan: '#5CD6E6',
  thinkBorder: 'rgba(255,255,255,0.25)',
  btnTint: 'rgba(255,255,255,0.06)',

  shadow: '#000000',
  scrimSoft: 'rgba(0,0,0,0.28)',
  scrimModal: 'rgba(0,0,0,0.62)',
  amberBorder: 'rgba(245,165,36,0.35)',
  greenBorder: 'rgba(74,222,128,0.3)',
  redBorder: 'rgba(255,92,92,0.35)',
  onDanger: '#FFFFFF',
  terminalBg: '#050807',
  terminalBorder: 'rgba(74,222,128,0.42)',
  terminalHairline: 'rgba(74,222,128,0.14)',
}

const OLED_SHAPE: Shape = {
  tileSize: 26,
  tileRadius: 3,
  rowMinHeight: 40,
  sheetRadius: 12,
  radiusCard: 4,
  radiusBubble: 4,
  radiusBubbleTail: 2,
  radiusComposer: 10,
  radiusChip: 4,
  composerBorder: 1,
  sendSize: 26,
  assistantCard: true,
  assistantAvatar: true,
  trayHeader: false,
  dashedThinking: false,
  drawerRoundedCap: false,
  modelChipTint: false,
  mochiIcons: true,
  askPlaceholder: 'Ask Mochi or enter a command…',
}

const SUNSET_PALETTE: Palette = {
  bg: '#1A0F12',
  bgCard: '#26161A',
  bgElev: '#321E23',
  bgRaised: '#321E23',
  bgHover: '#3E262C',
  bgWell: '#140B0D',
  inputBg: '#140B0D',
  scrim: 'rgba(0,0,0,0.55)',

  text: '#FFF5EE',
  textDim: '#E0C4B8',
  textMuted: '#B08C7E',
  textFaint: '#C29F91',

  accent: '#FF7A59',
  accentDark: '#C95236',
  onAccent: '#2A0D06',
  accentText: '#FFB199',
  accentLine: 'rgba(255,122,89,.5)',

  green: '#2FB57D',
  greenSoft: '#5EE0A4',
  red: '#FF5A6E',
  amber: '#FFB347',

  accentSoft: 'rgba(255,122,89,.12)',
  redSoft: 'rgba(255,90,110,.12)',
  amberSoft: 'rgba(255,179,71,.12)',
  greenTint: 'rgba(94,224,164,.12)',

  border: 'rgba(255,240,225,.08)',
  borderSoft: 'rgba(255,240,225,.06)',
  borderStrong: 'rgba(255,240,225,.15)',

  userBubble: '#321E23',
  userText: '#FFF5EE',
  assistantBubble: 'transparent',

  blush: '#FF9E7A',
  lav: '#D8A9C9',
  cyan: '#6AD7E8',
  thinkBorder: 'rgba(255,240,225,0.25)',
  btnTint: 'rgba(255,240,225,0.06)',

  shadow: '#000000',
  scrimSoft: 'rgba(0,0,0,0.28)',
  scrimModal: 'rgba(0,0,0,0.62)',
  amberBorder: 'rgba(255,179,71,0.35)',
  greenBorder: 'rgba(94,224,164,0.3)',
  redBorder: 'rgba(255,90,110,0.35)',
  onDanger: '#FFFFFF',
  terminalBg: '#050807',
  terminalBorder: 'rgba(94,224,164,0.42)',
  terminalHairline: 'rgba(94,224,164,0.14)',
}

const SUNSET_SHAPE: Shape = {
  tileSize: 30,
  tileRadius: 12,
  rowMinHeight: 46,
  sheetRadius: 26,
  radiusCard: 20,
  radiusBubble: 20,
  radiusBubbleTail: 8,
  radiusComposer: 24,
  radiusChip: 12,
  composerBorder: 1.5,
  sendSize: 30,
  assistantCard: true,
  assistantAvatar: true,
  trayHeader: true,
  dashedThinking: true,
  drawerRoundedCap: true,
  modelChipTint: true,
  mochiIcons: true,
  askPlaceholder: 'Ask Mochi or enter a command…',
}

const FOREST_PALETTE: Palette = {
  bg: '#07130C',
  bgCard: '#0F2317',
  bgElev: '#163222',
  bgRaised: '#163222',
  bgHover: '#1E4230',
  bgWell: '#050F09',
  inputBg: '#050F09',
  scrim: 'rgba(0,0,0,0.55)',

  text: '#F2FFF6',
  textDim: '#B6D8C1',
  textMuted: '#7BA98B',
  textFaint: '#8DB89C',

  accent: '#3DDC97',
  accentDark: '#1E9A66',
  onAccent: '#042417',
  accentText: '#86F2C2',
  accentLine: 'rgba(61,220,151,.5)',

  green: '#26C281',
  greenSoft: '#5EE3A7',
  red: '#FF6B6B',
  amber: '#F6B44C',

  accentSoft: 'rgba(61,220,151,.12)',
  redSoft: 'rgba(255,107,107,.12)',
  amberSoft: 'rgba(246,180,76,.12)',
  greenTint: 'rgba(94,227,167,.12)',

  border: 'rgba(226,255,238,.08)',
  borderSoft: 'rgba(226,255,238,.06)',
  borderStrong: 'rgba(226,255,238,.15)',

  userBubble: '#163222',
  userText: '#F2FFF6',
  assistantBubble: 'transparent',

  blush: '#F29C7E',
  lav: '#9FC7B8',
  cyan: '#5CD6E6',
  thinkBorder: 'rgba(226,255,238,0.25)',
  btnTint: 'rgba(226,255,238,0.06)',

  shadow: '#000000',
  scrimSoft: 'rgba(0,0,0,0.28)',
  scrimModal: 'rgba(0,0,0,0.62)',
  amberBorder: 'rgba(246,180,76,0.35)',
  greenBorder: 'rgba(94,227,167,0.3)',
  redBorder: 'rgba(255,107,107,0.35)',
  onDanger: '#FFFFFF',
  terminalBg: '#050807',
  terminalBorder: 'rgba(94,227,167,0.42)',
  terminalHairline: 'rgba(94,227,167,0.14)',
}

const FOREST_SHAPE: Shape = {
  tileSize: 28,
  tileRadius: 7,
  rowMinHeight: 46,
  sheetRadius: 24,
  radiusCard: 14,
  radiusBubble: 14,
  radiusBubbleTail: 5,
  radiusComposer: 20,
  radiusChip: 9,
  composerBorder: 1.5,
  sendSize: 28,
  assistantCard: false,
  assistantAvatar: true,
  trayHeader: true,
  dashedThinking: false,
  drawerRoundedCap: true,
  modelChipTint: true,
  mochiIcons: true,
  askPlaceholder: 'Ask Mochi or enter a command…',
}

const DUSK_PALETTE: Palette = {
  bg: '#120C20',
  bgCard: '#1D1433',
  bgElev: '#281C45',
  bgRaised: '#281C45',
  bgHover: '#332557',
  bgWell: '#0C0816',
  inputBg: '#0C0816',
  scrim: 'rgba(0,0,0,0.55)',

  text: '#F6F2FF',
  textDim: '#C6BBEA',
  textMuted: '#9184C2',
  textFaint: '#A397CF',

  accent: '#A78BFA',
  accentDark: '#7C5CE6',
  onAccent: '#170C38',
  accentText: '#D0C0FF',
  accentLine: 'rgba(167,139,250,.5)',

  green: '#34D399',
  greenSoft: '#6EE7B7',
  red: '#FB7185',
  amber: '#FBBF24',

  accentSoft: 'rgba(167,139,250,.12)',
  redSoft: 'rgba(251,113,133,.12)',
  amberSoft: 'rgba(251,191,36,.12)',
  greenTint: 'rgba(110,231,183,.12)',

  border: 'rgba(238,228,255,.08)',
  borderSoft: 'rgba(238,228,255,.06)',
  borderStrong: 'rgba(238,228,255,.15)',

  userBubble: '#281C45',
  userText: '#F6F2FF',
  assistantBubble: 'transparent',

  blush: '#F4A6C8',
  lav: '#C4B5FD',
  cyan: '#67E8F9',
  thinkBorder: 'rgba(238,228,255,0.25)',
  btnTint: 'rgba(238,228,255,0.06)',

  shadow: '#000000',
  scrimSoft: 'rgba(0,0,0,0.28)',
  scrimModal: 'rgba(0,0,0,0.62)',
  amberBorder: 'rgba(251,191,36,0.35)',
  greenBorder: 'rgba(110,231,183,0.3)',
  redBorder: 'rgba(251,113,133,0.35)',
  onDanger: '#FFFFFF',
  terminalBg: '#050807',
  terminalBorder: 'rgba(110,231,183,0.42)',
  terminalHairline: 'rgba(110,231,183,0.14)',
}

const DUSK_SHAPE: Shape = {
  tileSize: 28,
  tileRadius: 14,
  rowMinHeight: 44,
  sheetRadius: 28,
  radiusCard: 18,
  radiusBubble: 18,
  radiusBubbleTail: 10,
  radiusComposer: 22,
  radiusChip: 14,
  composerBorder: 1.5,
  sendSize: 30,
  assistantCard: true,
  assistantAvatar: true,
  trayHeader: true,
  dashedThinking: true,
  drawerRoundedCap: true,
  modelChipTint: true,
  mochiIcons: true,
  askPlaceholder: 'Ask Mochi or enter a command…',
}

const CATPPUCCIN_PALETTE: Palette = {
  bg: '#1E1E2E',
  bgCard: '#313244',
  bgElev: '#45475A',
  bgRaised: '#45475A',
  bgHover: '#585B70',
  bgWell: '#181825',
  inputBg: '#181825',
  scrim: 'rgba(0,0,0,0.55)',

  text: '#CDD6F4',
  textDim: '#BAC2DE',
  textMuted: '#9399B2',
  textFaint: '#A6ADC8',

  accent: '#89B4FA',
  accentDark: '#6294E8',
  onAccent: '#11111B',
  accentText: '#B4CDFF',
  accentLine: 'rgba(137,180,250,.5)',

  green: '#A6E3A1',
  greenSoft: '#B9F0B5',
  red: '#F38BA8',
  amber: '#F9E2AF',

  accentSoft: 'rgba(137,180,250,.12)',
  redSoft: 'rgba(243,139,168,.12)',
  amberSoft: 'rgba(249,226,175,.12)',
  greenTint: 'rgba(185,240,181,.14)',

  border: 'rgba(205,214,244,.10)',
  borderSoft: 'rgba(205,214,244,.06)',
  borderStrong: 'rgba(205,214,244,.18)',

  userBubble: '#45475A',
  userText: '#CDD6F4',
  assistantBubble: 'transparent',

  blush: '#F5C2E7',
  lav: '#B4BEFE',
  cyan: '#89DCEB',
  thinkBorder: 'rgba(205,214,244,0.25)',
  btnTint: 'rgba(205,214,244,0.06)',

  shadow: '#000000',
  scrimSoft: 'rgba(0,0,0,0.28)',
  scrimModal: 'rgba(0,0,0,0.62)',
  amberBorder: 'rgba(249,226,175,0.35)',
  greenBorder: 'rgba(185,240,181,0.3)',
  redBorder: 'rgba(243,139,168,0.35)',
  onDanger: '#FFFFFF',
  terminalBg: '#050807',
  terminalBorder: 'rgba(185,240,181,0.42)',
  terminalHairline: 'rgba(185,240,181,0.14)',
}

const CATPPUCCIN_SHAPE: Shape = {
  tileSize: 28,
  tileRadius: 6,
  rowMinHeight: 42,
  sheetRadius: 18,
  radiusCard: 10,
  radiusBubble: 14,
  radiusBubbleTail: 4,
  radiusComposer: 16,
  radiusChip: 8,
  composerBorder: 1,
  sendSize: 28,
  assistantCard: true,
  assistantAvatar: true,
  trayHeader: false,
  dashedThinking: false,
  drawerRoundedCap: false,
  modelChipTint: true,
  mochiIcons: true,
  askPlaceholder: 'Ask Mochi or enter a command…',
}

function makeBuiltin(
  id: string,
  name: string,
  description: string,
  appearance: ThemeAppearance,
  colors: Partial<Palette>,
  shapes: Shape,
  tags: string[],
): ThemeDefinition {
  return {
    schemaVersion: 1,
    id,
    name,
    description,
    author: 'Moch',
    tags,
    appearance,
    status: 'published',
    colors: { ...colors },
    shapes: { ...shapes },
    builtin: true,
    version: 1,
  }
}

export const BUILTIN_THEMES: ThemeDefinition[] = [
  makeBuiltin(
    'mocheme',
    'Mocheme',
    "Mochi's palette + cute mochi shapes",
    'dark',
    MOHEME_PALETTE,
    MOHEME_SHAPE,
    ['default', 'warm', 'orange'],
  ),
  makeBuiltin(
    'relay',
    'Relay',
    'The classic cyan-on-teal look',
    'dark',
    RELAY_PALETTE,
    RELAY_SHAPE,
    ['classic', 'cyan'],
  ),
  makeBuiltin(
    'matcha',
    'Matcha Mocha',
    'Mossy green calm with mint highlights',
    'dark',
    MATCHA_PALETTE,
    MOHEME_SHAPE,
    ['flavor', 'green', 'mint'],
  ),
  makeBuiltin(
    'sakura',
    'Sakura Moko',
    'Plum twilight with blossom pink accents',
    'dark',
    SAKURA_PALETTE,
    MOHEME_SHAPE,
    ['flavor', 'plum', 'pink'],
  ),
  makeBuiltin(
    'espresso',
    'Espresso Morin',
    'Dark roast warmth with crema amber',
    'dark',
    ESPRESSO_PALETTE,
    MOHEME_SHAPE,
    ['flavor', 'warm', 'amber'],
  ),
  makeBuiltin(
    'cream',
    'Cream Daylight',
    'Light cream canvas with visor-navy ink',
    'light',
    CREAM_PALETTE,
    MOHEME_SHAPE,
    ['flavor', 'light', 'cream'],
  ),
  makeBuiltin(
    'daylight',
    'Daylight',
    'A clean, bright paper theme for daytime reading',
    'light',
    DAYLIGHT_PALETTE,
    DAYLIGHT_SHAPE,
    ['light', 'paper', 'day'],
  ),
  makeBuiltin(
    'oled',
    'OLED Black',
    'True-black surfaces with crisp blue accents',
    'dark',
    OLED_PALETTE,
    OLED_SHAPE,
    ['oled', 'black', 'minimal'],
  ),
  makeBuiltin(
    'sunset',
    'Sunset',
    'Warm coral and amber tones with soft rounded cards',
    'dark',
    SUNSET_PALETTE,
    SUNSET_SHAPE,
    ['warm', 'coral', 'rounded'],
  ),
  makeBuiltin(
    'forest',
    'Forest',
    'Deep evergreen surfaces with a fresh mint accent',
    'dark',
    FOREST_PALETTE,
    FOREST_SHAPE,
    ['green', 'nature', 'calm'],
  ),
  makeBuiltin(
    'dusk',
    'Dusk',
    'Violet twilight with generous rounded geometry',
    'dark',
    DUSK_PALETTE,
    DUSK_SHAPE,
    ['purple', 'violet', 'rounded'],
  ),
  makeBuiltin(
    'catppuccin',
    'Catppuccin',
    'Soft mocha tones with pastel accents',
    'dark',
    CATPPUCCIN_PALETTE,
    CATPPUCCIN_SHAPE,
    ['pastel', 'mocha', 'soft'],
  ),
]

export const PUBLISHED_BUILTIN_THEMES: ThemeDefinition[] = BUILTIN_THEMES.filter(
  (t) => t.status === 'published',
)

/** Curated style presets: semantic starting points, not full palettes. */
export const THEME_STYLE_PRESETS: ThemeStylePreset[] = [
  {
    id: 'cozy',
    name: 'Cozy',
    description: 'Warm terracotta, cream ink, soft rounded cards and a paper-soft backdrop.',
    appearance: 'dark',
    colors: { bg: '#1B1410', text: '#F6EADF', accent: '#E07A5F', green: '#81B29A', red: '#D96C5F', amber: '#F2CC8F' },
    shapes: { radiusCard: 18, radiusBubble: 18, radiusComposer: 22, assistantCard: true, assistantAvatar: true },
    fonts: { body: 'lora' },
    wallpaper: { kind: 'preset', preset: 'aurora', shade: 0.55 },
    icons: { pack: 'lucide' },
    tags: ['warm', 'soft', 'reading'],
  },
  {
    id: 'premium',
    name: 'Premium',
    description: 'Deep charcoal, restrained gold accent, crisp surfaces and generous spacing.',
    appearance: 'dark',
    colors: { bg: '#0E0F12', text: '#F5F1E8', accent: '#D4AF37', green: '#7FAF9B', red: '#D46A6A', amber: '#D4AF37' },
    shapes: { radiusCard: 10, radiusBubble: 14, radiusComposer: 16, trayHeader: true, modelChipTint: false },
    fonts: { body: 'space-grotesk' },
    icons: { pack: 'lucide' },
    tags: ['gold', 'premium', 'minimal'],
  },
  {
    id: 'minimal',
    name: 'Minimal',
    description: 'Bright paper surfaces, ink text and one confident blue accent.',
    appearance: 'light',
    colors: { bg: '#F7F5F0', text: '#17181A', accent: '#2563EB', green: '#15803D', red: '#B91C1C', amber: '#B45309' },
    shapes: { radiusCard: 8, radiusBubble: 12, radiusComposer: 14 },
    fonts: { body: 'inter' },
    wallpaper: { kind: 'preset', preset: 'paper', shade: 0.2 },
    icons: { pack: 'lucide' },
    tags: ['light', 'clean', 'paper'],
  },
  {
    id: 'playful',
    name: 'Playful',
    description: 'Candy pink, lilac shadows, rounded bubbles and a bright aurora backdrop.',
    appearance: 'dark',
    colors: { bg: '#1B1035', text: '#FFF7FB', accent: '#FF6B9D', green: '#4ADE80', red: '#FB7185', amber: '#FBBF24' },
    shapes: { radiusCard: 22, radiusBubble: 22, radiusComposer: 26, assistantCard: true, dashedThinking: true },
    fonts: { body: 'space-grotesk' },
    wallpaper: { kind: 'preset', preset: 'aurora', shade: 0.5 },
    icons: { pack: 'lucide' },
    tags: ['fun', 'pink', 'rounded'],
  },
  {
    id: 'oled',
    name: 'OLED',
    description: 'True black, crisp blue accents and tight geometry for AMOLED screens.',
    appearance: 'dark',
    colors: { bg: '#000000', text: '#F8FAFC', accent: '#38BDF8', green: '#22C55E', red: '#EF4444', amber: '#F59E0B' },
    shapes: { radiusCard: 6, radiusBubble: 10, radiusComposer: 12 },
    fonts: { body: 'inter' },
    icons: { pack: 'lucide' },
    tags: ['black', 'amoled', 'crisp'],
  },
  {
    id: 'focus',
    name: 'Focus',
    description: 'Slate surfaces, mint status color and a calm forest backdrop.',
    appearance: 'dark',
    colors: { bg: '#0F172A', text: '#E2E8F0', accent: '#34D399', green: '#34D399', red: '#F87171', amber: '#FBBF24' },
    shapes: { radiusCard: 12, radiusBubble: 12, radiusComposer: 16 },
    fonts: { body: 'jetbrains-mono' },
    wallpaper: { kind: 'preset', preset: 'forest', shade: 0.5 },
    icons: { pack: 'lucide' },
    tags: ['calm', 'work', 'green'],
  },
  {
    id: 'editorial',
    name: 'Editorial',
    description: 'Cream paper, dark brown ink, serif headings and a quiet terracotta accent.',
    appearance: 'light',
    colors: { bg: '#FBF7EF', text: '#2B2118', accent: '#B45309', green: '#3F6212', red: '#9F1239', amber: '#B45309' },
    shapes: { radiusCard: 4, radiusBubble: 8, radiusComposer: 10 },
    fonts: { body: 'lora' },
    wallpaper: { kind: 'preset', preset: 'paper', shade: 0.15 },
    icons: { pack: 'lucide' },
    tags: ['serif', 'paper', 'editorial'],
  },
  {
    id: 'neon',
    name: 'Neon',
    description: 'Violet-black base, electric lilac accent and cyan status highlights.',
    appearance: 'dark',
    colors: { bg: '#05010D', text: '#F5F3FF', accent: '#A855F7', green: '#22D3EE', red: '#FB7185', amber: '#FDE047' },
    shapes: { radiusCard: 16, radiusBubble: 18, radiusComposer: 20 },
    fonts: { body: 'space-grotesk' },
    wallpaper: { kind: 'preset', preset: 'dusk', shade: 0.45 },
    icons: { pack: 'lucide' },
    tags: ['neon', 'violet', 'dark'],
  },
]

export function getStylePreset(idOrName: string): ThemeStylePreset | null {
  const wanted = String(idOrName || '').trim().toLowerCase()
  if (!wanted) return null
  return THEME_STYLE_PRESETS.find((p) => p.id === wanted || p.name.toLowerCase() === wanted) ?? null
}

const BUILTIN_BY_ID: Map<string, ThemeDefinition> = new Map(BUILTIN_THEMES.map((t) => [t.id, t]))

/** Live token objects — mutated in place by applyResolvedTheme, read by style factories. */
export const C = { ...MOHEME_PALETTE }
export const S = { ...MOHEME_SHAPE }

/**
 * Live expanded-theme tokens (typography, wallpaper, icon pack). Mutated in
 * place by applyResolvedTheme so component references stay live; subscribe
 * with useThemeExtras() (themeVersion-backed).
 */
export const T: { fonts: ThemeFonts; wallpaper: ThemeWallpaper; icons: ThemeIcons } = {
  fonts: { ...DEFAULT_THEME_FONTS },
  wallpaper: { ...DEFAULT_THEME_WALLPAPER },
  icons: { ...DEFAULT_THEME_ICONS },
}

/** Descriptive non-fatal warnings from loading custom workspace assets. */
export const assetWarnings: string[] = []
/** Reactive mirror of assetWarnings for UI consumers. */
export const assetWarningsAtom = atom<string[]>([])

/** Live custom icon pack map (pack ref + iconName -> file URI). */
const customIconsState: { pack: string; icons: Record<string, string> } = {
  pack: '',
  icons: {},
}

/** Live read of the currently loaded custom icon pack (used by Icon.tsx). */
export function getCustomIcons(): { pack: string; icons: Record<string, string> } {
  return customIconsState
}

/**
 * Workspace asset directories on the host. The guest agent sees these as
 * /workspace/moch-theme/{fonts,images,icons/<pack>}/. Falls back to relative
 * strings when expo-file-system is unavailable (Node tests).
 */
export function themeWorkspaceDirs(): {
  workspace: string
  assets: string
  fonts: string
  images: string
  icons: string
} {
  let doc = ''
  try {
    const fs = require('expo-file-system/legacy') as { documentDirectory?: string | null }
    if (typeof fs.documentDirectory === 'string') doc = fs.documentDirectory
  } catch {
    // Node tests / partial environment.
  }
  if (doc && !doc.endsWith('/')) doc += '/'
  const workspace = `${doc}.hermes/workspace`
  const assets = `${workspace}/moch-theme`
  return {
    workspace,
    assets,
    fonts: `${assets}/fonts`,
    images: `${assets}/images`,
    icons: `${assets}/icons`,
  }
}

/** Bumps on every switch; useStyles subscribes to it. */
export const themeVersion = atom(0)
export const themeId = atom<string>('mocheme')
export const themeAppearance = atom<ThemeAppearance>('dark')
export const userThemesAtom = atom<ThemeDefinition[]>([])
export const draftSessionAtom = atom<ThemeDraftSession | null>(null)

export const themeStorageKeys = {
  active: 'hermes.theme.active.v2',
  legacy: 'hermes.theme.v1',
  library: 'hermes.themes.library.v2',
  draftBackup: 'hermes.theme.draft.v2',
  history: 'hermes.theme.history.v1',
} as const

// ── Storage seam (no react-native at module scope) ─────────────────────────

export interface ThemeStorage {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

const memoryStore = new Map<string, string>()
const memoryStorage: ThemeStorage = {
  async getItem(key) {
    return memoryStore.get(key) ?? null
  },
  async setItem(key, value) {
    memoryStore.set(key, value)
  },
  async removeItem(key) {
    memoryStore.delete(key)
  },
}

let storageOverride: ThemeStorage | null = null
let cachedStorage: ThemeStorage | null = null
let persistChain: Promise<void> = Promise.resolve()

/** Test seam — inject an in-memory/fake storage adapter. */
export function _useThemeStorageForTests(adapter: ThemeStorage | null) {
  storageOverride = adapter
  cachedStorage = null
  persistChain = Promise.resolve()
}

/** Wait for queued fire-and-forget theme writes (used by tests). */
export function flushThemePersistence(): Promise<void> {
  return persistChain
}

function getStorage(): ThemeStorage {
  if (storageOverride) return storageOverride
  if (cachedStorage) return cachedStorage
  try {
    const mod = require('@react-native-async-storage/async-storage') as { default?: ThemeStorage } & ThemeStorage
    const candidate = mod?.default ?? mod
    if (candidate && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function') {
      cachedStorage = candidate
      return candidate
    }
  } catch {
    // Node / tests without the native module: fall through to memory.
  }
  cachedStorage = memoryStorage
  return memoryStorage
}

async function storageRead(key: string): Promise<string | null> {
  try {
    const value = await getStorage().getItem(key)
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

async function storageWrite(key: string, value: string): Promise<boolean> {
  try {
    await getStorage().setItem(key, value)
    return true
  } catch {
    return false
  }
}

async function storageRemove(key: string): Promise<void> {
  try {
    const s = getStorage()
    if (typeof s.removeItem === 'function') await s.removeItem(key)
    else await s.setItem(key, '')
  } catch {
    // Ignore.
  }
}

function queuePersist<T = void>(fn: () => Promise<T>): Promise<T> {
  const next = persistChain.then(() => fn()).catch((e) => { throw e })
  // keep chain
  persistChain = next.then(() => {}, () => {})
  return next
}

// ── Color validation + math ────────────────────────────────────────────────

interface RGB {
  r: number
  g: number
  b: number
  a: number
}

function parseColor(input: string): RGB | null {
  if (typeof input !== 'string') return null
  const s = input.trim()
  if (!s) return null
  if (s.toLowerCase() === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (!/^[0-9a-f]+$/i.test(hex)) return null
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
      }
    }
    if (hex.length === 6) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1,
      }
    }
    if (hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: parseInt(hex.slice(6, 8), 16) / 255,
      }
    }
    return null
  }
  const paren = s.indexOf('(')
  if (paren < 0 || !s.endsWith(')')) return null
  const fn = s.slice(0, paren).trim().toLowerCase()
  if (fn !== 'rgb' && fn !== 'rgba') return null
  const parts = s.slice(paren + 1, -1).split(',').map((p) => p.trim())
  if (fn === 'rgb' && parts.length !== 3) return null
  if (fn === 'rgba' && parts.length !== 4) return null
  const nums = parts.map((p) => Number(p))
  if (nums.some((n) => !Number.isFinite(n))) return null
  const [r, g, b] = nums
  const a = fn === 'rgba' ? nums[3] : 1
  if (r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) return null
  if (a < 0 || a > 1) return null
  return { r: Math.round(r), g: Math.round(g), b: Math.round(b), a }
}

export function isValidColor(value: unknown): value is string {
  return typeof value === 'string' && parseColor(value) !== null
}

function rgbToHex(rgb: RGB): string {
  const h = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0')
  return `#${h(rgb.r)}${h(rgb.g)}${h(rgb.b)}`.toUpperCase()
}

function mixRgb(a: RGB, b: RGB, t: number): RGB {
  const clampT = Math.max(0, Math.min(1, t))
  return {
    r: a.r + (b.r - a.r) * clampT,
    g: a.g + (b.g - a.g) * clampT,
    b: a.b + (b.b - a.b) * clampT,
    a: 1,
  }
}

function mixHex(a: string, b: string, t: number): string {
  const pa = parseColor(a)
  const pb = parseColor(b)
  if (!pa || !pb) return a
  return rgbToHex(mixRgb(pa, pb, t))
}

function rgbaFrom(color: string, alpha: number): string {
  const p = parseColor(color)
  if (!p) return color
  const a = Math.max(0, Math.min(1, alpha))
  const trimmed = Number(a.toFixed(4)).toString()
  return `rgba(${Math.round(p.r)},${Math.round(p.g)},${Math.round(p.b)},${trimmed})`
}

function relativeLuminance(rgb: RGB): number {
  const channel = (v: number) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b)
}

function contrastRatioRgb(a: RGB, b: RGB): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}

function inkForAccent(accent: string): string {
  const p = parseColor(accent)
  if (!p) return '#FFFFFF'
  const white: RGB = { r: 255, g: 255, b: 255, a: 1 }
  const dark: RGB = { r: 0x2e, g: 0x1a, b: 0x08, a: 1 }
  const withWhite = contrastRatioRgb(white, p)
  const withDark = contrastRatioRgb(dark, p)
  return withDark >= withWhite ? '#2E1A08' : '#FFFFFF'
}

// ── Token validation ───────────────────────────────────────────────────────

const PALETTE_KEYS = Object.keys(MOHEME_PALETTE) as (keyof Palette)[]
const SHAPE_KEYS = Object.keys(MOHEME_SHAPE) as (keyof Shape)[]

const SHAPE_NUMBER_LIMITS: Partial<Record<keyof Shape, [number, number]>> = {
  tileSize: [16, 48],
  tileRadius: [0, 48],
  rowMinHeight: [30, 72],
  sheetRadius: [0, 48],
  radiusCard: [0, 48],
  radiusBubble: [0, 48],
  radiusBubbleTail: [0, 48],
  radiusComposer: [0, 48],
  radiusChip: [0, 48],
  composerBorder: [0, 4],
  sendSize: [18, 48],
}

const SHAPE_BOOLEAN_KEYS: (keyof Shape)[] = [
  'assistantCard',
  'assistantAvatar',
  'trayHeader',
  'dashedThinking',
  'drawerRoundedCap',
  'modelChipTint',
  'mochiIcons',
]

const COLOR_FORMAT_HINT = '#RGB, #RRGGBB, #RRGGBBAA, rgb(r,g,b), rgba(r,g,b,a) or transparent'

const BUILTIN_FONT_SET = new Set<string>(BUNDLED_FONT_IDS)
const CUSTOM_FONT_RE = /^custom:fonts\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,119})\.(ttf|otf)$/
const CUSTOM_IMAGE_RE = /^custom:images\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,119})\.(png|jpg|jpeg|webp)$/
const CUSTOM_ICON_RE = /^custom:icons\/([A-Za-z0-9_-]{1,64})$/

function isValidCustomFontRef(value: string): boolean {
  const m = CUSTOM_FONT_RE.exec(value)
  return !!m && !m[1].includes('..')
}

function isValidCustomImageRef(value: string): boolean {
  const m = CUSTOM_IMAGE_RE.exec(value)
  return !!m && !m[1].includes('..')
}

export function isValidFontFamilyRef(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (BUILTIN_FONT_SET.has(value) || isValidCustomFontRef(value))
  )
}

export function isValidWallpaperImageSource(value: unknown): value is string {
  return typeof value === 'string' && isValidCustomImageRef(value)
}

export function isValidIconPackRef(value: unknown): value is string {
  if (value === 'lucide' || value === 'ionicons') return true
  return typeof value === 'string' && CUSTOM_ICON_RE.test(value)
}

function clampNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

/** Normalize a wallpaper to its canonical shape (default shade 0.35, opacity 1). */
export function normalizeWallpaper(w: ThemeWallpaper | undefined | null): ThemeWallpaper {
  if (!w || typeof w !== 'object' || w.kind === 'none') return { kind: 'none' }
  if (w.kind === 'preset' && WALLPAPER_PRESET_IDS.includes(w.preset)) {
    return {
      kind: 'preset',
      preset: w.preset,
      shade: clampNumber(w.shade, WALLPAPER_DEFAULT_SHADE, WALLPAPER_SHADE_MIN, WALLPAPER_SHADE_MAX),
      opacity: clampNumber(w.opacity, WALLPAPER_DEFAULT_OPACITY, WALLPAPER_OPACITY_MIN, WALLPAPER_OPACITY_MAX),
    }
  }
  if (w.kind === 'image' && isValidCustomImageRef(w.source)) {
    return {
      kind: 'image',
      source: w.source,
      shade: clampNumber(w.shade, WALLPAPER_DEFAULT_SHADE, WALLPAPER_SHADE_MIN, WALLPAPER_SHADE_MAX),
      opacity: clampNumber(w.opacity, WALLPAPER_DEFAULT_OPACITY, WALLPAPER_OPACITY_MIN, WALLPAPER_OPACITY_MAX),
    }
  }
  return { kind: 'none' }
}

function validateNumberInRange(raw: unknown, label: string, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error(
      `Invalid ${label}: ${JSON.stringify(raw)}. Expected a number in ${min}..${max}.`,
    )
  }
  return Math.max(min, Math.min(max, raw))
}

function validateFontsPatch(raw: unknown): Partial<ThemeFonts> {
  if (!isPlainObject(raw)) {
    throw new Error('fonts must be an object with optional body, mono, and scale fields.')
  }
  const out: Partial<ThemeFonts> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'body' || key === 'mono') {
      if (!isValidFontFamilyRef(value)) {
        throw new Error(
          `Invalid font family for "${key}": ${JSON.stringify(value)}. Use one of ${BUNDLED_FONT_IDS.join(', ')}, or a safe custom ref "custom:fonts/<file>.ttf|.otf" (filename letters, digits, ., _, -; no "..").`,
        )
      }
      out[key] = value
    } else if (key === 'scale') {
      out.scale = validateNumberInRange(value, 'font scale', FONT_SCALE_MIN, FONT_SCALE_MAX)
    } else {
      throw new Error(`Unknown font field "${key}". Valid font fields: body, mono, scale.`)
    }
  }
  return out
}

function validateWallpaperPatch(raw: unknown): ThemeWallpaper {
  if (!isPlainObject(raw)) {
    throw new Error(
      'wallpaper must be an object: {"kind":"none"}, {"kind":"preset","preset":...}, or {"kind":"image","source":"custom:images/..."}.',
    )
  }
  const kind = raw.kind
  if (kind === 'none') {
    const extra = Object.keys(raw).filter((k) => k !== 'kind')
    if (extra.length) {
      throw new Error(
        `Unknown wallpaper field(s) for kind "none": ${extra.join(', ')}. Only "kind" is allowed.`,
      )
    }
    return { kind: 'none' }
  }
  if (kind === 'preset' || kind === 'image') {
    const allowed =
      kind === 'preset' ? ['kind', 'preset', 'shade', 'opacity'] : ['kind', 'source', 'shade', 'opacity']
    const extra = Object.keys(raw).filter((k) => !allowed.includes(k))
    if (extra.length) {
      throw new Error(
        `Unknown wallpaper field(s) for kind "${kind}": ${extra.join(', ')}. Allowed fields: ${allowed.join(', ')}.`,
      )
    }
    const shade =
      raw.shade === undefined
        ? undefined
        : validateNumberInRange(raw.shade, 'wallpaper shade', WALLPAPER_SHADE_MIN, WALLPAPER_SHADE_MAX)
    const opacity =
      raw.opacity === undefined
        ? undefined
        : validateNumberInRange(raw.opacity, 'wallpaper opacity', WALLPAPER_OPACITY_MIN, WALLPAPER_OPACITY_MAX)
    if (kind === 'preset') {
      if (typeof raw.preset !== 'string' || !WALLPAPER_PRESET_IDS.includes(raw.preset as WallpaperPresetId)) {
        throw new Error(
          `Invalid wallpaper preset: ${JSON.stringify(raw.preset)}. Valid presets: ${WALLPAPER_PRESET_IDS.join(', ')}.`,
        )
      }
      return {
        kind: 'preset',
        preset: raw.preset as WallpaperPresetId,
        ...(shade !== undefined ? { shade } : {}),
        ...(opacity !== undefined ? { opacity } : {}),
      }
    }
    if (!isValidWallpaperImageSource(raw.source)) {
      throw new Error(
        `Invalid wallpaper image source: ${JSON.stringify(raw.source)}. Use "custom:images/<filename>.png|.jpg|.jpeg|.webp" with a safe filename (letters, digits, ., _, -; no ".." or subdirectories).`,
      )
    }
    return {
      kind: 'image',
      source: raw.source,
      ...(shade !== undefined ? { shade } : {}),
      ...(opacity !== undefined ? { opacity } : {}),
    }
  }
  throw new Error(
    `Invalid wallpaper kind: ${JSON.stringify(kind)}. Expected "none", "preset", or "image".`,
  )
}

function validateIconsPatch(raw: unknown): Partial<ThemeIcons> {
  if (!isPlainObject(raw)) {
    throw new Error('icons must be an object with optional pack field.')
  }
  const out: Partial<ThemeIcons> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'pack') {
      throw new Error(`Unknown icon field "${key}". Valid icon fields: pack.`)
    }
    if (!isValidIconPackRef(value)) {
      throw new Error(
        `Invalid icon pack: ${JSON.stringify(value)}. Use "lucide", "ionicons", or "custom:icons/<folderName>" (folder name letters, digits, _, -; 1..64 chars).`,
      )
    }
    out.pack = value
  }
  return out
}

export interface ThemePatchValidation {
  colors: Partial<Palette>
  shapes: Partial<Shape>
  appearance?: ThemeAppearance
  fonts?: Partial<ThemeFonts>
  wallpaper?: ThemeWallpaper
  icons?: Partial<ThemeIcons>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Soft fill / scrim tokens that are required to be translucent (or explicit transparent). */
const ALPHA_REQUIRED_TOKENS: readonly string[] = [
  'accentSoft',
  'redSoft',
  'amberSoft',
  'greenTint',
  'scrim',
  'scrimSoft',
  'scrimModal',
]

/**
 * Border / line / tint / bubble tokens that are intentionally rgba or
 * transparent in the built-in palettes. They may be translucent or opaque;
 * they are never part of a readable text/background contrast pair.
 */
const ALPHA_OPTIONAL_TOKENS: readonly string[] = [
  'accentLine',
  'border',
  'borderSoft',
  'borderStrong',
  'assistantBubble',
  'thinkBorder',
  'btnTint',
  'amberBorder',
  'greenBorder',
  'redBorder',
  'terminalBorder',
  'terminalHairline',
]

/**
 * Readable text and surface tokens that must stay fully opaque. Transparency
 * here makes contrast unmeasurable and can bypass the catastrophic-patch
 * guard (null ratios), leaving text unreadable over wallpaper.
 */
const OPAQUE_REQUIRED_TOKENS: readonly string[] = [
  'bg',
  'bgCard',
  'bgElev',
  'bgRaised',
  'bgHover',
  'bgWell',
  'inputBg',
  'text',
  'textDim',
  'textMuted',
  'textFaint',
  'userBubble',
  'userText',
  'accentText',
  'onAccent',
  'onDanger',
]

/**
 * Validate and clamp a theme patch. Throws a descriptive Error naming the bad
 * token (or listing unknown tokens) before any live token can be corrupted.
 */
export function validateThemePatch(patch: {
  colors?: Record<string, unknown>
  shapes?: Record<string, unknown>
  appearance?: unknown
  fonts?: unknown
  wallpaper?: unknown
  icons?: unknown
}): ThemePatchValidation {
  if (!isPlainObject(patch)) throw new Error('Theme patch must be an object')
  const colors: Partial<Palette> = {}
  const shapes: Partial<Shape> = {}
  let appearance: ThemeAppearance | undefined
  let fonts: Partial<ThemeFonts> | undefined
  let wallpaper: ThemeWallpaper | undefined
  let icons: Partial<ThemeIcons> | undefined

  if (patch.colors !== undefined) {
    if (!isPlainObject(patch.colors)) {
      throw new Error('colors must be an object mapping palette token names to color strings')
    }
    for (const [key, raw] of Object.entries(patch.colors)) {
      if (!PALETTE_KEYS.includes(key as keyof Palette)) {
        throw new Error(`Unknown color token "${key}". Valid color tokens: ${PALETTE_KEYS.join(', ')}`)
      }
      if (typeof raw !== 'string' || !isValidColor(raw)) {
        throw new Error(
          `Invalid color for "${key}": ${JSON.stringify(raw)}. Use ${COLOR_FORMAT_HINT}.`,
        )
      }
      const trimmed = raw.trim()
      const normalized = trimmed.toLowerCase() === 'transparent' ? 'transparent' : trimmed
      const parsedColor = normalized === 'transparent' ? null : parseColor(normalized)
      const isTransparent = normalized === 'transparent'
      const isTranslucent = isTransparent || (parsedColor ? parsedColor.a < 1 : false)
      const isAlphaRequired = ALPHA_REQUIRED_TOKENS.includes(key)
      const isAlphaAllowed = isAlphaRequired || ALPHA_OPTIONAL_TOKENS.includes(key)
      if (isAlphaRequired) {
        if (!isTransparent && (!parsedColor || parsedColor.a >= 1)) {
          throw new Error(
            `Invalid color for "${key}": soft/scrim tokens must be translucent (for example rgba(...,0.12) or transparent), got ${JSON.stringify(raw)}.`,
          )
        }
      } else if (isTranslucent && !isAlphaAllowed && OPAQUE_REQUIRED_TOKENS.includes(key)) {
        throw new Error(
          `Invalid color for "${key}": ${JSON.stringify(raw)} is transparent or translucent, but this readable text/surface token must be opaque. Use a solid color (#RGB, #RRGGBB, or rgb() with alpha 1); translucency is reserved for soft fills, scrims, borders, lines and tints.`,
        )
      }
      ;(colors as Record<string, string>)[key] = normalized
    }
  }

  if (patch.shapes !== undefined) {
    if (!isPlainObject(patch.shapes)) {
      throw new Error('shapes must be an object mapping shape token names to values')
    }
    for (const [key, raw] of Object.entries(patch.shapes)) {
      if (!SHAPE_KEYS.includes(key as keyof Shape)) {
        throw new Error(`Unknown shape token "${key}". Valid shape tokens: ${SHAPE_KEYS.join(', ')}`)
      }
      const limit = SHAPE_NUMBER_LIMITS[key as keyof Shape]
      if (limit) {
        const n = typeof raw === 'number' ? raw : NaN
        if (!Number.isFinite(n)) {
          throw new Error(
            `Invalid shape value for "${key}": ${JSON.stringify(raw)}. Expected a number in ${limit[0]}..${limit[1]}.`,
          )
        }
        ;(shapes as Record<string, number>)[key] = Math.max(limit[0], Math.min(limit[1], n))
        continue
      }
      if (SHAPE_BOOLEAN_KEYS.includes(key as keyof Shape)) {
        if (typeof raw !== 'boolean') {
          throw new Error(
            `Invalid shape value for "${key}": ${JSON.stringify(raw)}. Expected a boolean (true or false).`,
          )
        }
        ;(shapes as Record<string, boolean>)[key] = raw
        continue
      }
      if (key === 'askPlaceholder') {
        if (typeof raw !== 'string') {
          throw new Error(
            `Invalid shape value for "askPlaceholder": ${JSON.stringify(raw)}. Expected a string (max 80 chars).`,
          )
        }
        shapes.askPlaceholder = raw.slice(0, 80)
        continue
      }
    }
  }

  if (patch.appearance !== undefined) {
    if (patch.appearance !== 'dark' && patch.appearance !== 'light') {
      throw new Error(
        `Invalid appearance: ${JSON.stringify(patch.appearance)}. Expected "dark" or "light".`,
      )
    }
    appearance = patch.appearance
  }

  if (patch.fonts !== undefined) fonts = validateFontsPatch(patch.fonts)
  if (patch.wallpaper !== undefined) wallpaper = validateWallpaperPatch(patch.wallpaper)
  if (patch.icons !== undefined) icons = validateIconsPatch(patch.icons)

  const out: ThemePatchValidation = { colors, shapes }
  if (appearance !== undefined) out.appearance = appearance
  if (fonts !== undefined) out.fonts = fonts
  if (wallpaper !== undefined) out.wallpaper = wallpaper
  if (icons !== undefined) out.icons = icons
  return out
}

// ── Resolution + derivation ────────────────────────────────────────────────

interface ThemeBase {
  colors: Palette
  shapes: Shape
  fonts: ThemeFonts
  wallpaper: ThemeWallpaper
  icons: ThemeIcons
}

function extrasForBuiltin(
  def: ThemeDefinition,
): { fonts: ThemeFonts; wallpaper: ThemeWallpaper; icons: ThemeIcons } {
  const shapes = def.shapes as Shape
  const pack =
    def.icons?.pack && isValidIconPackRef(def.icons.pack)
      ? def.icons.pack
      : shapes.mochiIcons
        ? 'lucide'
        : 'ionicons'
  return {
    fonts: { ...DEFAULT_THEME_FONTS, ...(def.fonts as Partial<ThemeFonts> | undefined) },
    wallpaper: normalizeWallpaper(def.wallpaper),
    icons: { pack },
  }
}

function inheritedIconsPack(basedOn: string | undefined, seen: Set<string>): string | undefined {
  let currentId = basedOn
  const visited = new Set(seen)
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId)
    const builtin = BUILTIN_BY_ID.get(currentId)
    if (builtin) {
      return builtin.icons?.pack && isValidIconPackRef(builtin.icons.pack)
        ? builtin.icons.pack
        : undefined
    }
    const user = userThemesAtom.get().find((t) => t.id === currentId)
    if (!user) return undefined
    if (user.icons?.pack && isValidIconPackRef(user.icons.pack)) return user.icons.pack
    currentId = user.basedOn
  }
  return undefined
}

function baseFor(
  appearance: ThemeAppearance,
  basedOn: string | undefined,
  seen: Set<string>,
): ThemeBase {
  if (basedOn) {
    const builtin = BUILTIN_BY_ID.get(basedOn)
    if (builtin && builtin.appearance === appearance) {
      return {
        colors: { ...(builtin.colors as Palette) },
        shapes: { ...(builtin.shapes as Shape) },
        ...extrasForBuiltin(builtin),
      }
    }
    const user = userThemesAtom.get().find((t) => t.id === basedOn)
    if (user && !seen.has(user.id) && user.appearance === appearance) {
      const nextSeen = new Set(seen)
      const resolved = resolveThemeInternal(user, nextSeen)
      return {
        colors: { ...resolved.colors },
        shapes: { ...resolved.shapes },
        fonts: { ...resolved.fonts },
        wallpaper: normalizeWallpaper(resolved.wallpaper),
        icons: { ...resolved.icons },
      }
    }
  }
  const fallback = appearance === 'light' ? BUILTIN_BY_ID.get('daylight')! : BUILTIN_BY_ID.get('mocheme')!
  return {
    colors: { ...(fallback.colors as Palette) },
    shapes: { ...(fallback.shapes as Shape) },
    ...extrasForBuiltin(fallback),
  }
}

function resolveThemeInternal(def: ThemeDefinition, seen: Set<string>): ResolvedTheme {
  if (!def || typeof def !== 'object') throw new Error('Invalid theme definition')
  if (def.appearance !== 'dark' && def.appearance !== 'light') {
    throw new Error(`Invalid appearance: ${JSON.stringify(def.appearance)}. Expected "dark" or "light".`)
  }
  const scopedSeen = new Set(seen)
  if (def.id) scopedSeen.add(def.id)
  const validated = validateThemePatch({
    colors: def.colors as Record<string, unknown> | undefined,
    shapes: def.shapes as Record<string, unknown> | undefined,
    fonts: def.fonts as unknown,
    wallpaper: def.wallpaper as unknown,
    icons: def.icons as unknown,
  })
  const base = baseFor(def.appearance, def.basedOn, scopedSeen)
  const colors: Palette = { ...base.colors, ...validated.colors }
  const shapes: Shape = { ...base.shapes, ...validated.shapes }
  const supplied = validated.colors
  const has = (key: keyof Palette) => Object.prototype.hasOwnProperty.call(supplied, key)

  // Derive soft/accent/border tokens from the supplied seed colors only when
  // a seed was supplied and the derived token was not written explicitly.
  if (has('bg')) {
    const bg = colors.bg
    const text = colors.text
    if (def.appearance === 'light') {
      if (!has('bgCard')) colors.bgCard = mixHex(bg, '#FFFFFF', 0.55)
      if (!has('bgElev')) colors.bgElev = mixHex(bg, '#FFFFFF', 0.75)
      if (!has('bgRaised')) colors.bgRaised = colors.bgElev
      if (!has('bgHover')) colors.bgHover = mixHex(bg, text, 0.08)
      if (!has('bgWell')) colors.bgWell = mixHex(bg, text, 0.05)
      if (!has('inputBg')) colors.inputBg = mixHex(bg, '#FFFFFF', 0.65)
    } else {
      if (!has('bgCard')) colors.bgCard = mixHex(bg, '#FFFFFF', 0.07)
      if (!has('bgElev')) colors.bgElev = mixHex(bg, '#FFFFFF', 0.11)
      if (!has('bgRaised')) colors.bgRaised = colors.bgElev
      if (!has('bgHover')) colors.bgHover = mixHex(bg, '#FFFFFF', 0.15)
      if (!has('bgWell')) colors.bgWell = mixHex(bg, '#000000', 0.3)
      if (!has('inputBg')) colors.inputBg = colors.bgWell
    }
    if (!has('terminalBg')) {
      colors.terminalBg =
        def.appearance === 'light'
          ? mixHex(bg, '#000000', 0.85)
          : mixHex(bg, '#000000', 0.35)
    }
  }
  if (has('text')) {
    const text = colors.text
    const bg = colors.bg
    if (!has('textDim')) colors.textDim = mixHex(text, bg, 0.25)
    if (!has('textMuted')) colors.textMuted = mixHex(text, bg, 0.52)
    if (!has('textFaint')) colors.textFaint = mixHex(text, bg, 0.4)
    if (!has('border')) colors.border = rgbaFrom(text, 0.08)
    if (!has('borderSoft')) colors.borderSoft = rgbaFrom(text, 0.06)
    if (!has('borderStrong')) colors.borderStrong = rgbaFrom(text, 0.15)
    if (!has('thinkBorder')) colors.thinkBorder = rgbaFrom(text, 0.25)
    if (!has('btnTint')) colors.btnTint = rgbaFrom(text, 0.06)
  }
  if (!has('userText') && (has('bg') || has('userBubble'))) {
    colors.userText = inkForAccent(colors.userBubble)
  }
  if (has('accent')) {
    if (!has('accentSoft')) colors.accentSoft = rgbaFrom(colors.accent, 0.12)
    if (!has('accentLine')) colors.accentLine = rgbaFrom(colors.accent, 0.5)
    if (!has('accentDark')) colors.accentDark = mixHex(colors.accent, '#000000', 0.22)
    if (!has('accentText')) colors.accentText = mixHex(colors.accent, colors.text, 0.35)
    if (!has('onAccent')) colors.onAccent = inkForAccent(colors.accent)
  }
  if (!has('redSoft')) colors.redSoft = rgbaFrom(colors.red, 0.12)
  if (!has('amberSoft')) colors.amberSoft = rgbaFrom(colors.amber, 0.12)
  if (!has('greenTint')) colors.greenTint = rgbaFrom(has('greenSoft') ? colors.greenSoft : colors.green, 0.12)
  if (has('red')) {
    if (!has('redBorder')) colors.redBorder = rgbaFrom(colors.red, 0.35)
    if (!has('onDanger')) colors.onDanger = inkForAccent(colors.red)
  }
  if (has('amber') && !has('amberBorder')) colors.amberBorder = rgbaFrom(colors.amber, 0.35)
  if (has('green') || has('greenSoft')) {
    const greenSeed = has('greenSoft') ? colors.greenSoft : colors.green
    if (!has('greenBorder')) colors.greenBorder = rgbaFrom(greenSeed, 0.3)
    if (!has('terminalBorder')) colors.terminalBorder = rgbaFrom(greenSeed, 0.42)
    if (!has('terminalHairline')) colors.terminalHairline = rgbaFrom(greenSeed, 0.14)
  }

  const fonts: ThemeFonts = { ...base.fonts, ...(validated.fonts ?? {}) }
  const wallpaper: ThemeWallpaper = normalizeWallpaper(validated.wallpaper ?? base.wallpaper)
  const explicitPack = validated.icons?.pack
  const pack =
    explicitPack ??
    inheritedIconsPack(def.basedOn, scopedSeen) ??
    (shapes.mochiIcons ? 'lucide' : 'ionicons')
  const icons: ThemeIcons = { pack }
  shapes.mochiIcons = pack !== 'ionicons'

  // The resolved definition keeps the full concrete palette/shape/extras so
  // consumers (export, library, UI) can copy them without re-deriving.
  const definition: ThemeDefinition = {
    ...def,
    schemaVersion: 1,
    colors: { ...colors },
    shapes: { ...shapes },
    fonts: { ...fonts },
    wallpaper: { ...wallpaper },
    icons: { ...icons },
  }

  return { definition, colors, shapes, fonts, wallpaper, icons }
}

/** Resolve a theme definition over its base, validating/clamping tokens and deriving smart defaults. */
export function resolveTheme(def: ThemeDefinition): ResolvedTheme {
  const seen = new Set<string>()
  if (def && typeof def.id === 'string' && def.id) seen.add(def.id)
  return resolveThemeInternal(def, seen)
}

// ── Library + lookups ──────────────────────────────────────────────────────

export function resolveThemeRef(idOrName: string): string | null {
  if (typeof idOrName !== 'string' || !idOrName.trim()) return null
  const wanted = idOrName.trim()
  if (BUILTIN_BY_ID.has(wanted)) return wanted
  const lib = userThemesAtom.get()
  if (lib.some((t) => t.id === wanted)) return wanted
  // case-insensitive unique name
  const nameLower = wanted.toLowerCase()
  const matches = lib.filter((t) => (t.name || '').trim().toLowerCase() === nameLower)
  if (matches.length === 1) return matches[0].id
  // builtin by name
  const builtinMatches = BUILTIN_THEMES.filter(
    (t) => (t.name || '').trim().toLowerCase() === nameLower,
  )
  if (builtinMatches.length === 1) return builtinMatches[0].id
  if (matches.length === 0 && builtinMatches.length === 0) {
    // maybe id-like in draft? no
  }
  return null
}

export function isBuiltinThemeId(id: string): boolean {
  return BUILTIN_BY_ID.has(id)
}

/** True when a user-library entry overrides a shipped builtin with the same id. */
export function isThemeOverridden(id: string): boolean {
  return BUILTIN_BY_ID.has(id) && userThemesAtom.get().some((t) => t.id === id)
}

export function listPublishedThemes(): ThemeDefinition[] {
  const lib = userThemesAtom.get()
  const builtinSlots = PUBLISHED_BUILTIN_THEMES.map(
    (builtin) => lib.find((t) => t.id === builtin.id) ?? builtin,
  )
  const userPublished = lib
    .filter((t) => t.status === 'published' && !BUILTIN_BY_ID.has(t.id))
    .slice()
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
  const seen = new Set<string>()
  const out: ThemeDefinition[] = []
  for (const t of [...userPublished, ...builtinSlots]) {
    if (seen.has(t.id)) continue
    seen.add(t.id)
    out.push(t)
  }
  return out
}

export function listSavedThemes(): ThemeDefinition[] {
  return userThemesAtom.get().filter((t) => t.status === 'saved')
}

export function listDraftThemes(): ThemeDefinition[] {
  return userThemesAtom.get().filter((t) => t.status === 'draft')
}

export function getThemeById(id: string): ResolvedTheme | null {
  const open = draftSessionAtom.get()
  if (open && (open.id === id || open.editingId === id)) {
    try {
      const editingId = open.editingId ?? open.id
      return resolveTheme(draftSessionToDefinition(open, open.editingStatus ?? 'draft', editingId))
    } catch {
      // fall through
    }
  }
  const user = userThemesAtom.get().find((t) => t.id === id)
  if (user) {
    try {
      return resolveTheme(user)
    } catch {
      return null
    }
  }
  const builtin = BUILTIN_BY_ID.get(id)
  if (builtin) return resolveTheme(builtin)
  return null
}

/**
 * Remove the user override for a builtin theme and restore the shipped
 * builtin. If that builtin is active it is re-applied live and persisted;
 * the active id stays the same.
 */
export function duplicateTheme(id: string, name?: string): ThemeDefinition {
  const resolvedId = resolveThemeRef(id) ?? id
  const resolved = getThemeById(resolvedId)
  if (!resolved) throw new Error(`Unknown theme "${resolvedId}".`)
  const newId = newUserThemeId('custom')
  const def = finalizeDup(resolved.definition, newId, name)
  upsertUserTheme(def)
  void saveUserThemes()
  return def
}

function finalizeDup(def: ThemeDefinition, newId: string, name?: string): ThemeDefinition {
  return {
    ...def,
    id: newId,
    name: name ?? `${def.name} Copy`,
    status: 'saved',
    builtin: false,
    overridden: undefined,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

// ── Committed history (post-save undo/redo) ────────────────────────────────

export interface ThemeCommitRecord {
  id: string
  beforeLibrary: ThemeDefinition | null
  /** Resolved theme to restore live when undoing (shipped builtin or prior user theme). */
  restoreTheme: ThemeDefinition
  after: ThemeDefinition
  activeBefore: string
  at: number
}

let commitHistory: ThemeCommitRecord[] = []
let redoHistory: ThemeCommitRecord[] = []

export function getCommitHistory(): ThemeCommitRecord[] {
  return commitHistory.slice()
}

/** Test seam — clear post-save undo/redo history between scenarios. */
export function _clearCommitHistoryForTests(): void {
  commitHistory = []
  redoHistory = []
}

async function persistCommitHistory(): Promise<void> {
  await queuePersist(() => storageWrite(themeStorageKeys.history, JSON.stringify(commitHistory)))
}

async function loadCommitHistory(): Promise<void> {
  const raw = await storageRead(themeStorageKeys.history)
  if (!raw) {
    commitHistory = []
    redoHistory = []
    return
  }
  try {
    const parsed = JSON.parse(raw)
    commitHistory = Array.isArray(parsed)
      ? parsed.filter((r) => r && typeof r.id === 'string' && r.after && r.restoreTheme).slice(-10)
      : []
    redoHistory = []
  } catch {
    commitHistory = []
    redoHistory = []
  }
}

export function recordThemeCommit(
  beforeLibrary: ThemeDefinition | null,
  restoreTheme: ThemeDefinition,
  after: ThemeDefinition,
  activeBefore: string,
): void {
  commitHistory.push({
    id: after.id,
    beforeLibrary,
    restoreTheme,
    after,
    activeBefore,
    at: Date.now(),
  })
  if (commitHistory.length > 10) commitHistory = commitHistory.slice(-10)
  redoHistory = []
  void persistCommitHistory()
}

export async function undoLastThemeCommit(): Promise<{ restored: ThemeDefinition; active: string }> {
  if (draftSessionAtom.get()) {
    throw new Error('A theme draft is open. Use theme_undo to step the draft, or commit/discard it first.')
  }
  const record = commitHistory.pop()
  if (!record) throw new Error('No theme draft is open and there are no committed theme changes to undo. Call theme_begin or theme_edit first.')
  if (record.beforeLibrary) upsertUserTheme(record.beforeLibrary)
  else removeUserThemeFromLibrary(record.id)
  const restored = resolveTheme(record.restoreTheme)
  applyResolvedTheme(restored)
  themeId.set(record.activeBefore)
  await saveUserThemes()
  await persistActiveThemeId(record.activeBefore)
  await persistCommitHistory()
  redoHistory.push(record)
  return { restored: record.restoreTheme, active: record.activeBefore }
}

export async function redoLastThemeCommit(): Promise<{ restored: ThemeDefinition; active: string }> {
  if (draftSessionAtom.get()) {
    throw new Error('A theme draft is open. Use theme_redo to step the draft, or commit/discard it first.')
  }
  const record = redoHistory.pop()
  if (!record) throw new Error('No theme draft is open and there is nothing to redo. Call theme_begin or theme_edit first.')
  upsertUserTheme(record.after)
  const resolved = resolveTheme(record.after)
  applyResolvedTheme(resolved)
  themeId.set(record.after.id)
  await saveUserThemes()
  await persistActiveThemeId(record.after.id)
  await persistCommitHistory()
  commitHistory.push(record)
  return { restored: record.after, active: record.after.id }
}

export function deleteTheme(id: string): {
  deleted: boolean
  restoredBuiltin: boolean
  activeNow: string
  draftClosed: boolean
} {
  const resolvedId = resolveThemeRef(id) ?? id
  let draftClosed = false
  const open = draftSessionAtom.get()
  if (open && (open.editingId === resolvedId || open.id === resolvedId)) {
    draftSessionAtom.set(null)
    void saveDraftBackup(null)
    draftClosed = true
  }
  const existing = userThemesAtom.get().find((t) => t.id === resolvedId)
  if (!existing) {
    // builtin with no override: nothing to remove
    return { deleted: false, restoredBuiltin: false, activeNow: themeId.get() || 'mocheme', draftClosed }
  }
  if (isBuiltinThemeId(resolvedId)) {
    resetTheme(resolvedId)
    return { deleted: true, restoredBuiltin: true, activeNow: themeId.get() || resolvedId, draftClosed }
  }
  removeUserThemeFromLibrary(resolvedId)
  if (themeId.get() === resolvedId) {
    const fallback = getThemeById('mocheme') ?? resolveTheme(BUILTIN_THEMES[0])
    applyResolvedTheme(fallback)
    themeId.set(fallback.definition.id)
    void persistActiveThemeId(fallback.definition.id)
  }
  void saveUserThemes()
  return { deleted: true, restoredBuiltin: false, activeNow: themeId.get() || 'mocheme', draftClosed }
}
export function resetTheme(id: string): { id: string; restored: ThemeDefinition; hadOverride: boolean; draftClosed: boolean } {
  const resolvedId = resolveThemeRef(id) ?? id
  let draftClosed = false
  const open = draftSessionAtom.get()
  if (open && (open.editingId === resolvedId || open.id === resolvedId)) {
    draftSessionAtom.set(null)
    void saveDraftBackup(null)
    draftClosed = true
  }
  const builtin = BUILTIN_BY_ID.get(resolvedId)
  if (!builtin) {
    throw new Error(
      `Cannot reset theme "${resolvedId}": only builtin theme ids can be reset to their shipped version.`,
    )
  }
  const hadOverride = userThemesAtom.get().some((t) => t.id === resolvedId)
  if (hadOverride) removeUserThemeFromLibrary(resolvedId)
  const resolved = resolveTheme(builtin)
  if (themeId.get() === resolvedId) {
    applyResolvedTheme(resolved)
    void persistActiveThemeId(resolvedId)
  }
  if (hadOverride) void saveUserThemes()
  return { id: resolvedId, restored: resolved.definition, hadOverride, draftClosed }
}

export function upsertUserTheme(def: ThemeDefinition): void {
  const lib = userThemesAtom.get()
  const idx = lib.findIndex((t) => t.id === def.id)
  if (idx >= 0) {
    const next = lib.slice()
    next[idx] = def
    userThemesAtom.set(next)
  } else {
    userThemesAtom.set([...lib, def])
  }
}

export function removeUserThemeFromLibrary(id: string): void {
  const lib = userThemesAtom.get()
  if (!lib.some((t) => t.id === id)) return
  userThemesAtom.set(lib.filter((t) => t.id !== id))
}

export function newUserThemeId(prefix = 'custom'): string {
  let id = ''
  for (let attempt = 0; attempt < 8; attempt++) {
    const rand = Math.random().toString(36).slice(2, 8)
    id = `${prefix}-${Date.now().toString(36)}-${rand}`
    if (!BUILTIN_BY_ID.has(id) && !userThemesAtom.get().some((t) => t.id === id)) break
  }
  return id
}

export function draftSessionToDefinition(
  session: ThemeDraftSession,
  status: ThemeStatus,
  id: string = session.id,
): ThemeDefinition {
  const isBuiltin = isBuiltinThemeId(id)
  const draftDef: ThemeDefinition = {
    schemaVersion: 1,
    id,
    name: session.name || 'My theme',
    description: session.description,
    author: session.author,
    tags: session.tags,
    appearance: session.appearance,
    status,
    basedOn: session.basedOn,
    colors: { ...session.colors },
    shapes: { ...session.shapes },
    fonts: { ...DEFAULT_THEME_FONTS, ...session.fonts },
    wallpaper: normalizeWallpaper(session.wallpaper),
    icons: { ...DEFAULT_THEME_ICONS, ...session.icons },
    builtin: isBuiltin,
    ...(isBuiltin ? { overridden: true } : {}),
    createdAt: session.createdAt,
    updatedAt: Date.now(),
    version: 1,
  }
  const resolved = resolveTheme(draftDef)
  return {
    ...draftDef,
    colors: { ...resolved.colors },
    shapes: { ...resolved.shapes },
    fonts: { ...resolved.fonts },
    wallpaper: { ...resolved.wallpaper },
    icons: { ...resolved.icons },
  }
}

// ── Persistence ────────────────────────────────────────────────────────────

export async function loadUserThemes(): Promise<ThemeDefinition[]> {
  const raw = await storageRead(themeStorageKeys.library)
  if (!raw) {
    userThemesAtom.set([])
    return []
  }
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      userThemesAtom.set([])
      return []
    }
    const valid: ThemeDefinition[] = []
    for (const entry of parsed) {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || !entry.id) continue
      if (typeof entry.name !== 'string') continue
      if (entry.appearance !== 'dark' && entry.appearance !== 'light') continue
      if (entry.status !== 'published' && entry.status !== 'saved' && entry.status !== 'draft') continue
      const isBuiltin = isBuiltinThemeId(entry.id)
      const def: ThemeDefinition = {
        ...(entry as unknown as ThemeDefinition),
        schemaVersion: 1 as const,
        builtin: isBuiltin,
      }
      if (isBuiltin) def.overridden = true
      else delete def.overridden
      try {
        resolveTheme(def)
        valid.push(def)
      } catch {
        // Skip corrupt entries rather than failing the whole library.
      }
    }
    userThemesAtom.set(valid)
    return valid
  } catch {
    userThemesAtom.set([])
    return []
  }
}

export async function saveUserThemes(themes?: ThemeDefinition[]): Promise<void> {
  if (themes) userThemesAtom.set(themes)
  const body = JSON.stringify(userThemesAtom.get())
  const ok = await queuePersist(() => storageWrite(themeStorageKeys.library, body))
  if (!ok) throw new Error('Failed to persist theme library.')
}

export async function persistActiveThemeId(id: string): Promise<void> {
  const ok = await queuePersist(() => storageWrite(themeStorageKeys.active, id))
  if (!ok) throw new Error('Failed to persist the active theme.')
}

export async function saveDraftBackup(session: ThemeDraftSession | null): Promise<void> {
  if (!session) {
    await queuePersist(() => storageRemove(themeStorageKeys.draftBackup))
    return
  }
  const body = JSON.stringify(session)
  await queuePersist(() => storageWrite(themeStorageKeys.draftBackup, body))
}

export async function readDraftBackup(): Promise<ThemeDraftSession | null> {
  const raw = await storageRead(themeStorageKeys.draftBackup)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as ThemeDraftSession
    if (!isPlainObject(parsed) || typeof parsed.id !== 'string' || !parsed.id) return null
    if (typeof parsed.name !== 'string') return null
    if (parsed.appearance !== 'dark' && parsed.appearance !== 'light') return null
    if (!isPlainObject(parsed.colors) || !isPlainObject(parsed.shapes)) return null
    if (!Array.isArray(parsed.history)) return null
    const editingId =
      typeof parsed.editingId === 'string' && parsed.editingId.trim() ? parsed.editingId : undefined
    const editingStatus =
      parsed.editingStatus === 'published' ||
      parsed.editingStatus === 'saved' ||
      parsed.editingStatus === 'draft'
        ? parsed.editingStatus
        : undefined
    const extras = validateThemePatch({
      fonts: (parsed as unknown as { fonts?: unknown }).fonts,
      wallpaper: (parsed as unknown as { wallpaper?: unknown }).wallpaper,
      icons: (parsed as unknown as { icons?: unknown }).icons,
    })
    const defaultIcons: ThemeIcons =
      isPlainObject(parsed.shapes) && parsed.shapes.mochiIcons === false
        ? { pack: 'ionicons' }
        : { pack: 'lucide' }
    const fonts: ThemeFonts = { ...DEFAULT_THEME_FONTS, ...(extras.fonts ?? {}) }
    const wallpaper = normalizeWallpaper(extras.wallpaper ?? { kind: 'none' })
    const icons: ThemeIcons = { ...defaultIcons, ...(extras.icons ?? {}) }
    const history = parsed.history
      .map((snap: unknown): ThemeDraftSession['history'][number] | null => {
        if (!isPlainObject(snap)) return null
        let snapExtras: ThemePatchValidation | null = null
        try {
          snapExtras = validateThemePatch({
            fonts: snap.fonts,
            wallpaper: snap.wallpaper,
            icons: snap.icons,
          })
        } catch {
          snapExtras = null
        }
        const snapshot: ThemeDraftSession['history'][number] = {
          colors: (isPlainObject(snap.colors) ? snap.colors : {}) as Partial<Palette>,
          shapes: (isPlainObject(snap.shapes) ? snap.shapes : {}) as Partial<Shape>,
          fonts: { ...fonts, ...(snapExtras?.fonts ?? {}) },
          wallpaper: normalizeWallpaper(snapExtras?.wallpaper ?? wallpaper),
          icons: { ...icons, ...(snapExtras?.icons ?? {}) },
          appearance: snap.appearance === 'light' ? 'light' : 'dark',
          name: typeof snap.name === 'string' ? snap.name : parsed.name,
          description: typeof snap.description === 'string' ? snap.description : undefined,
          author: typeof snap.author === 'string' ? snap.author : undefined,
          tags: Array.isArray(snap.tags) ? (snap.tags as string[]) : undefined,
        }
        return snapshot
      })
      .filter((s): s is ThemeDraftSession['history'][number] => s !== null)
    return {
      ...parsed,
      tags: Array.isArray(parsed.tags) ? parsed.tags : undefined,
      shapes: parsed.shapes ?? {},
      colors: parsed.colors ?? {},
      fonts,
      wallpaper,
      icons,
      history,
      revision: typeof parsed.revision === 'number' ? parsed.revision : 1,
      cursor: typeof parsed.cursor === 'number' ? parsed.cursor : 0,
      previousActiveId: typeof parsed.previousActiveId === 'string' ? parsed.previousActiveId : 'mocheme',
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      ...(editingId ? { editingId } : {}),
      ...(editingStatus ? { editingStatus } : {}),
    }
  } catch {
    return null
  }
}

// ── Apply / switch ─────────────────────────────────────────────────────────

export let pendingExtrasSync: Promise<void> = Promise.resolve()

/** Wait for the last fire-and-forget extras sync (used by tests). */
export function flushThemeExtras(): Promise<void> {
  return pendingExtrasSync.catch(() => {})
}

function assignWallpaperInPlace(target: ThemeWallpaper, next: ThemeWallpaper): void {
  const obj = target as unknown as Record<string, unknown>
  for (const key of Object.keys(obj)) delete obj[key]
  Object.assign(obj, next)
}

/** Apply a resolved theme to the live tokens. Screens restyle via useStyles. */
export function applyResolvedTheme(resolved: ResolvedTheme): void {
  Object.assign(C, resolved.colors)
  Object.assign(S, resolved.shapes)
  Object.assign(T.fonts, resolved.fonts)
  assignWallpaperInPlace(T.wallpaper, normalizeWallpaper(resolved.wallpaper))
  Object.assign(T.icons, resolved.icons)
  S.mochiIcons = T.icons.pack !== 'ionicons'
  applyThemeFonts(T.fonts)
  themeAppearance.set(resolved.definition.appearance === 'light' ? 'light' : 'dark')
  themeVersion.set(themeVersion.get() + 1)
  pendingExtrasSync = syncThemeExtras(resolved).catch(() => {})
}

/** Apply a theme id to the live tokens without persisting it. */
export function applyTheme(id: ThemeId): void {
  const resolved = getThemeById(id) ?? resolveTheme(BUILTIN_BY_ID.get('mocheme')!)
  applyResolvedTheme(resolved)
  themeId.set(resolved.definition.id)
}

export function stashOpenDraftForSwitch(): string | null {
  const session = draftSessionAtom.get()
  if (!session) return null
  if (session.history.length === 1 && session.cursor === 0) {
    draftSessionAtom.set(null)
    void saveDraftBackup(null)
    return null
  }
  const name = `${session.name || 'My theme'} (unsaved edits)`
  const id = newUserThemeId('draft')
  const draftSession: ThemeDraftSession = { ...session, name, editingId: undefined, editingStatus: undefined, id }
  const def = draftSessionToDefinition(draftSession, 'draft', id)
  upsertUserTheme(def)
  draftSessionAtom.set(null)
  // Library first, then drop the backup: an interrupted write must not lose both.
  void (async () => {
    try {
      await saveUserThemes()
      await saveDraftBackup(null)
    } catch {
      // Keep the backup for recovery; the library entry was not persisted.
    }
  })()
  return id
}

/**
 * Restore the saved theme/library (default: Mocheme). Call once at startup.
 * Migrates the legacy `hermes.theme.v1` key and folds any persisted open draft
 * backup into the library as a saved draft without applying it live.
 */
export let lastFoldedDraftId: string | null = null

let loadThemeInFlight: Promise<void> | null = null
export function loadTheme(): Promise<void> {
  if (loadThemeInFlight) return loadThemeInFlight
  loadThemeInFlight = loadThemeImpl().finally(() => { loadThemeInFlight = null })
  return loadThemeInFlight
}
async function loadThemeImpl(): Promise<void> {
  try {
    await loadUserThemes()
    await loadCommitHistory()
    const backup = await readDraftBackup()
    // If a draft session is already open, do not fold its backup into a stray library draft.
    const openSession = draftSessionAtom.get()
    if (backup && !openSession) {
      // skip zero-change backups
      const hasChanges = !(backup.history.length === 1 && backup.cursor === 0)
      if (hasChanges) {
        try {
          lastFoldedDraftId = null
          // fold in-place backups under a new draft id named "<Name> (unsaved edits)", never overwriting target
          const foldId = backup.editingId ? newUserThemeId('draft') : backup.id
          const foldName = backup.editingId
            ? `${backup.name || 'My theme'} (unsaved edits)`
            : backup.name
          const backupWithName = { ...backup, name: foldName }
          const def = draftSessionToDefinition(backupWithName, 'draft', foldId)
          upsertUserTheme(def)
          lastFoldedDraftId = foldId
          // Library first, then drop the backup.
          await saveUserThemes()
          await storageRemove(themeStorageKeys.draftBackup)
        } catch {
          // Corrupt backup: ignore it; active theme still applies below.
          await storageRemove(themeStorageKeys.draftBackup)
        }
      } else {
        await storageRemove(themeStorageKeys.draftBackup)
      }
    }
    let active = await storageRead(themeStorageKeys.active)
    if (!active) {
      const legacy = await storageRead(themeStorageKeys.legacy)
      if (legacy === 'mocheme' || legacy === 'relay') {
        active = legacy
        await storageWrite(themeStorageKeys.active, legacy)
      }
    }
    const resolved = (active && getThemeById(active)) || resolveTheme(BUILTIN_BY_ID.get('mocheme')!)
    applyResolvedTheme(resolved)
    themeId.set(resolved.definition.id)
  } catch {
    // Storage failure keeps the default Mocheme palette already in C/S.
    const fallback = resolveTheme(BUILTIN_BY_ID.get('mocheme')!)
    applyResolvedTheme(fallback)
    themeId.set('mocheme')
  }
}

/**
 * Switch and persist the active theme. If an open draft session exists it is
 * first saved to the library as a draft so no iteration work is lost.
 */
export async function applyThemeById(id: string, opts?: { if_open?: 'stash' | 'error' | 'discard' }): Promise<{ active: string; name: string; stashedDraftId?: string | null }> {
  const ifOpen = opts?.if_open ?? 'stash'
  let stashedDraftId: string | null = null
  if (draftSessionAtom.get()) {
    if (ifOpen === 'error') throw new Error('draft_open')
    if (ifOpen === 'discard') {
      draftSessionAtom.set(null)
      void saveDraftBackup(null)
    } else {
      stashedDraftId = stashOpenDraftForSwitch()
    }
  }
  const resolvedId = resolveThemeRef(id) ?? id
  const resolved = getThemeById(resolvedId)
  if (!resolved) {
    const fallback = resolveTheme(BUILTIN_BY_ID.get('mocheme')!)
    applyResolvedTheme(fallback)
    themeId.set('mocheme')
    await persistActiveThemeId('mocheme')
    return { active: 'mocheme', name: fallback.definition.name, stashedDraftId }
  }
  applyResolvedTheme(resolved)
  themeId.set(resolved.definition.id)
  await persistActiveThemeId(resolved.definition.id)
  return { active: resolved.definition.id, name: resolved.definition.name, stashedDraftId }
}
export async function setTheme(id: ThemeId, opts?: { if_open?: 'stash' | 'error' | 'discard' }): Promise<void> {
  const ifOpen = opts?.if_open ?? 'stash'
  if (draftSessionAtom.get()) {
    if (ifOpen === 'error') throw new Error('draft_open')
    if (ifOpen === 'discard') {
      draftSessionAtom.set(null)
      void saveDraftBackup(null)
    } else {
      stashOpenDraftForSwitch()
    }
  }
  const resolvedId = resolveThemeRef(String(id)) ?? String(id)
  const resolved = getThemeById(resolvedId)
  if (!resolved) {
    const fallback = resolveTheme(BUILTIN_BY_ID.get('mocheme')!)
    applyResolvedTheme(fallback)
    themeId.set('mocheme')
    await persistActiveThemeId('mocheme')
    return
  }
  applyResolvedTheme(resolved)
  themeId.set(resolved.definition.id)
  await persistActiveThemeId(resolved.definition.id)
}

// ── Contrast ───────────────────────────────────────────────────────────────

function parseOpaqueColor(color: string): RGB | null {
  const parsed = parseColor(color)
  if (!parsed || parsed.a < 1) return null
  return parsed
}

/**
 * Contrast report for the key readable pairs in a resolved theme. rgba and
 * transparent tokens get a null ratio and are skipped from warnings. Text
 * pairs use the 4.5:1 AA threshold; accent/status UI pairs use 3:1.
 */
export function contrastReport(resolved: ResolvedTheme): ContrastReport {
  const c = resolved.colors
  const specs: Array<{
    label: string
    fg: string
    bg: string
    threshold: number
    kind: 'text' | 'muted' | 'ui'
  }> = [
    { label: 'text/bg', fg: c.text, bg: c.bg, threshold: 4.5, kind: 'text' },
    { label: 'text/bgCard', fg: c.text, bg: c.bgCard, threshold: 4.5, kind: 'text' },
    { label: 'text/bgElev', fg: c.text, bg: c.bgElev, threshold: 4.5, kind: 'text' },
    { label: 'text/inputBg', fg: c.text, bg: c.inputBg, threshold: 4.5, kind: 'text' },
    { label: 'textDim/bgCard', fg: c.textDim, bg: c.bgCard, threshold: 4.0, kind: 'text' },
    { label: 'textMuted/bgCard', fg: c.textMuted, bg: c.bgCard, threshold: 3.0, kind: 'muted' },
    { label: 'textFaint/bgCard', fg: c.textFaint, bg: c.bgCard, threshold: 3.0, kind: 'muted' },
    { label: 'userText/userBubble', fg: c.userText, bg: c.userBubble, threshold: 4.5, kind: 'text' },
    { label: 'accentText/bgCard', fg: c.accentText, bg: c.bgCard, threshold: 4.5, kind: 'text' },
    { label: 'accent/onAccent', fg: c.onAccent, bg: c.accent, threshold: 3, kind: 'ui' },
    { label: 'accent/bg', fg: c.accent, bg: c.bg, threshold: 3, kind: 'ui' },
    { label: 'red/bgCard', fg: c.red, bg: c.bgCard, threshold: 3, kind: 'ui' },
    { label: 'amber/bgCard', fg: c.amber, bg: c.bgCard, threshold: 3, kind: 'ui' },
    { label: 'green/bgCard', fg: c.green, bg: c.bgCard, threshold: 3, kind: 'ui' },
  ]
  const pairs: ContrastPair[] = []
  const warnings: string[] = []
  for (const spec of specs) {
    const fg = parseOpaqueColor(spec.fg)
    const bg = parseOpaqueColor(spec.bg)
    let ratio: number | null = null
    if (fg && bg) {
      const raw = contrastRatioRgb(fg, bg)
      ratio = Math.round(raw * 100) / 100
      const aaaThreshold = spec.kind === 'text' ? 7 : 4.5
      const aa = raw >= spec.threshold
      const aaa = raw >= aaaThreshold
      pairs.push({ label: spec.label, fg: spec.fg, bg: spec.bg, ratio, aa, aaa })
      if (!aa) {
        warnings.push(
          `${spec.label} contrast is ${ratio.toFixed(2)}:1 — below ${spec.threshold}:1 (AA). Adjust the colors for better readability.`,
        )
      }
    } else {
      pairs.push({ label: spec.label, fg: spec.fg, bg: spec.bg, ratio: null, aa: false, aaa: false })
      if (spec.kind === 'text') {
        warnings.push(
          `${spec.label} contrast cannot be measured because the text or background is transparent/translucent. Use opaque colors for readable text and surfaces.`,
        )
      }
    }
  }
  return { pairs, warnings }
}

// ── Styles + shared tokens ─────────────────────────────────────────────────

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

/** Live expanded-theme tokens: fonts, wallpaper, icons (subscribes themeVersion). */
export function useThemeExtras(): { fonts: ThemeFonts; wallpaper: ThemeWallpaper; icons: ThemeIcons } {
  useStore(themeVersion)
  return T
}

/** The Appearance picker's quick entries (swatches derived from resolved palettes). */
export const THEME_OPTIONS: { id: ThemeId; name: string; desc: string; swatches: string[] }[] = [
  {
    id: 'mocheme',
    name: 'Mocheme',
    desc: "Mochi's palette + cute mochi shapes",
    swatches: (() => {
      const r = resolveTheme(BUILTIN_BY_ID.get('mocheme')!).colors
      return [r.bg, r.accent, r.userBubble, r.blush]
    })(),
  },
  {
    id: 'relay',
    name: 'Relay',
    desc: 'The classic cyan-on-teal look',
    swatches: (() => {
      const r = resolveTheme(BUILTIN_BY_ID.get('relay')!).colors
      return [r.bg, r.accent, r.userBubble, r.bgElev]
    })(),
  },
  {
    id: 'matcha',
    name: 'Matcha Mocha',
    desc: 'Mossy green calm with mint highlights',
    swatches: (() => {
      const r = resolveTheme(BUILTIN_BY_ID.get('matcha')!).colors
      return [r.bg, r.accent, r.userBubble, r.blush]
    })(),
  },
  {
    id: 'sakura',
    name: 'Sakura Moko',
    desc: 'Plum twilight with blossom pink accents',
    swatches: (() => {
      const r = resolveTheme(BUILTIN_BY_ID.get('sakura')!).colors
      return [r.bg, r.accent, r.userBubble, r.lav]
    })(),
  },
  {
    id: 'espresso',
    name: 'Espresso Morin',
    desc: 'Dark roast warmth with crema amber',
    swatches: (() => {
      const r = resolveTheme(BUILTIN_BY_ID.get('espresso')!).colors
      return [r.bg, r.accent, r.userBubble, r.blush]
    })(),
  },
  {
    id: 'cream',
    name: 'Cream Daylight',
    desc: 'Light cream canvas with visor-navy ink',
    swatches: (() => {
      const r = resolveTheme(BUILTIN_BY_ID.get('cream')!).colors
      return [r.bg, r.accent, r.userBubble, r.text]
    })(),
  },
]

export const FONT = { regular: '400', medium: '500', bold: '700' } as const

/**
 * Bundled font family file maps (loaded in app/_layout.tsx). Families with
 * only 400/500 weights (the mono families) map semibold/bold to their 500 face.
 */
export const BUNDLED_FONT_FILES: Record<
  string,
  { regular: string; medium: string; semibold: string; bold: string }
> = {
  inter: {
    regular: 'Inter_400Regular',
    medium: 'Inter_500Medium',
    semibold: 'Inter_600SemiBold',
    bold: 'Inter_700Bold',
  },
  lora: {
    regular: 'Lora_400Regular',
    medium: 'Lora_500Medium',
    semibold: 'Lora_600SemiBold',
    bold: 'Lora_700Bold',
  },
  'space-grotesk': {
    regular: 'SpaceGrotesk_400Regular',
    medium: 'SpaceGrotesk_500Medium',
    semibold: 'SpaceGrotesk_600SemiBold',
    bold: 'SpaceGrotesk_700Bold',
  },
  'jetbrains-mono': {
    regular: 'JetBrainsMono_400Regular',
    medium: 'JetBrainsMono_500Medium',
    semibold: 'JetBrainsMono_500Medium',
    bold: 'JetBrainsMono_500Medium',
  },
  'fira-code': {
    regular: 'FiraCode_400Regular',
    medium: 'FiraCode_500Medium',
    semibold: 'FiraCode_500Medium',
    bold: 'FiraCode_500Medium',
  },
}

/** Aliased bundled families for UI pickers (body/display vs mono). */
export const BUNDLED_BODY_FONT_FAMILIES: Record<
  string,
  { regular: string; medium: string; semibold: string; bold: string }
> = {
  inter: BUNDLED_FONT_FILES.inter,
  lora: BUNDLED_FONT_FILES.lora,
  'space-grotesk': BUNDLED_FONT_FILES['space-grotesk'],
}

export const BUNDLED_MONO_FONT_FAMILIES: Record<
  string,
  { regular: string; medium: string; semibold: string; bold: string }
> = {
  'jetbrains-mono': BUNDLED_FONT_FILES['jetbrains-mono'],
  'fira-code': BUNDLED_FONT_FILES['fira-code'],
}

/**
 * Named static font families (loaded in app/_layout.tsx and updated in place
 * by applyThemeFonts on every theme switch). Set `fontFamily` only — with
 * static fonts also setting `fontWeight` makes Android synthesise a second bold.
 */
export const FF: {
  regular: string
  medium: string
  semibold: string
  bold: string
  mono: string
  monoMedium: string
} = {
  regular: 'Inter_400Regular',
  medium: 'Inter_500Medium',
  semibold: 'Inter_600SemiBold',
  bold: 'Inter_700Bold',
  mono: 'JetBrainsMono_400Regular',
  monoMedium: 'JetBrainsMono_500Medium',
}

/** Resolved custom font refs currently loaded through expo-font, keyed by ref. */
const loadedCustomFonts: Map<string, string> = new Map()
const customFontLoads: Map<string, Promise<{ ok: boolean; warning?: string }>> = new Map()

function customFontFileName(ref: string): string | null {
  if (!isValidCustomFontRef(ref)) return null
  return ref.slice('custom:fonts/'.length)
}

function fnv1a(value: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/** Deterministic RN-safe alias for a custom font ref. */
export function customFontAlias(ref: string): string {
  const fileName = customFontFileName(ref) ?? ref
  return `MochCustom_${fnv1a(fileName)}`
}

/** True once a custom font ref has been loaded through expo-font. */
export function isCustomFontLoaded(ref: string): boolean {
  return loadedCustomFonts.has(ref)
}

/** Test seam: mark a custom font ref as loaded so alias mapping can be tested in Node. */
export function _markCustomFontLoadedForTests(ref: string): void {
  if (isValidCustomFontRef(ref)) loadedCustomFonts.set(ref, customFontAlias(ref))
}

/**
 * Update FF in place for a resolved font selection. Custom refs map to their
 * loaded alias when available, otherwise fall back to Inter / JetBrains Mono.
 */
export function applyThemeFonts(fonts: Partial<ThemeFonts>): void {
  const bodyRef = typeof fonts.body === 'string' ? fonts.body : DEFAULT_THEME_FONTS.body
  const monoRef = typeof fonts.mono === 'string' ? fonts.mono : DEFAULT_THEME_FONTS.mono
  const bodyCustom = isValidCustomFontRef(bodyRef) ? loadedCustomFonts.get(bodyRef) : undefined
  const monoCustom = isValidCustomFontRef(monoRef) ? loadedCustomFonts.get(monoRef) : undefined
  const bodyFamily = bodyCustom
    ? { regular: bodyCustom, medium: bodyCustom, semibold: bodyCustom, bold: bodyCustom }
    : BUNDLED_FONT_FILES[bodyRef] ?? BUNDLED_FONT_FILES.inter
  const monoFamily = monoCustom
    ? { regular: monoCustom, medium: monoCustom, semibold: monoCustom, bold: monoCustom }
    : BUNDLED_FONT_FILES[monoRef] ?? BUNDLED_FONT_FILES['jetbrains-mono']
  Object.assign(FF, {
    regular: bodyFamily.regular,
    medium: bodyFamily.medium,
    semibold: bodyFamily.semibold,
    bold: bodyFamily.bold,
    mono: monoFamily.regular,
    monoMedium: monoFamily.medium,
  })
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ensureCustomFontLoaded(ref: string): Promise<{ ok: boolean; warning?: string }> {
  const inFlight = customFontLoads.get(ref)
  if (inFlight) return inFlight
  const task = loadCustomFontOnce(ref).finally(() => {
    customFontLoads.delete(ref)
  })
  customFontLoads.set(ref, task)
  return task
}

async function loadCustomFontOnce(ref: string): Promise<{ ok: boolean; warning?: string }> {
  const fileName = customFontFileName(ref)
  if (!fileName) {
    return { ok: false, warning: `Invalid custom font reference "${ref}"; falling back to built-in fonts.` }
  }
  if (loadedCustomFonts.has(ref)) return { ok: true }
  const dirs = themeWorkspaceDirs()
  let fsAvailable = false
  try {
    const fs = require('expo-file-system/legacy') as {
      documentDirectory?: string | null
      getInfoAsync?: (uri: string) => Promise<{ exists?: boolean }>
    }
    const doc = typeof fs.documentDirectory === 'string' ? fs.documentDirectory : ''
    if (!doc) {
      return {
        ok: false,
        warning: `Custom font "${ref}" could not be loaded (filesystem unavailable); falling back to built-in fonts.`,
      }
    }
    fsAvailable = true
    const uri = `${dirs.fonts}/${fileName}`
    if (typeof fs.getInfoAsync === 'function') {
      try {
        const info = await fs.getInfoAsync(uri)
        if (info && info.exists === false) {
          return {
            ok: false,
            warning: `Custom font "${ref}" was not found at /workspace/moch-theme/fonts/${fileName}; falling back to built-in fonts.`,
          }
        }
      } catch {
        // Existence check is best-effort.
      }
    }
    const FontMod = require('expo-font') as {
      loadAsync?: (map: Record<string, { uri: string }>) => Promise<void>
    }
    if (!FontMod || typeof FontMod.loadAsync !== 'function') {
      return {
        ok: false,
        warning: `Custom font "${ref}" could not be loaded because expo-font is unavailable; falling back to built-in fonts.`,
      }
    }
    const alias = customFontAlias(ref)
    await FontMod.loadAsync({ [alias]: { uri } })
    loadedCustomFonts.set(ref, alias)
    return { ok: true }
  } catch (error) {
    if (!fsAvailable) {
      return {
        ok: false,
        warning: `Custom font "${ref}" could not be loaded (${errMessage(error)}); falling back to built-in fonts.`,
      }
    }
    return {
      ok: false,
      warning: `Custom font "${ref}" failed to load (${errMessage(error)}); falling back to built-in fonts. Put the file in /workspace/moch-theme/fonts/${fileName}.`,
    }
  }
}

async function scanCustomIconPack(
  folder: string,
): Promise<{ ok: boolean; icons?: Record<string, string>; warning?: string }> {
  try {
    const fs = require('expo-file-system/legacy') as {
      documentDirectory?: string | null
      readDirectoryAsync?: (uri: string) => Promise<string[]>
    }
    const doc = typeof fs.documentDirectory === 'string' ? fs.documentDirectory : ''
    if (!doc || typeof fs.readDirectoryAsync !== 'function') {
      return {
        ok: false,
        warning: `Custom icon pack "custom:icons/${folder}" could not be read (filesystem unavailable); falling back to Lucide/Ionicons.`,
      }
    }
    const dirs = themeWorkspaceDirs()
    const base = `${dirs.icons}/${folder}`
    const dir = base.endsWith('/') ? base : `${base}/`
    const entries = await fs.readDirectoryAsync(dir)
    const icons: Record<string, string> = {}
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (typeof entry !== 'string' || !/\.png$/i.test(entry)) continue
      const name = entry.replace(/\.png$/i, '')
      if (!name) continue
      icons[name] = `${dir}${entry}`
    }
    if (Object.keys(icons).length === 0) {
      return {
        ok: false,
        warning: `Custom icon pack "custom:icons/${folder}" has no PNG icons in /workspace/moch-theme/icons/${folder}/; falling back to Lucide/Ionicons.`,
      }
    }
    return { ok: true, icons }
  } catch (error) {
    return {
      ok: false,
      warning: `Custom icon pack "custom:icons/${folder}" could not be read from /workspace/moch-theme/icons/${folder}/ (${errMessage(error)}); falling back to Lucide/Ionicons.`,
    }
  }
}

async function checkCustomImageExists(fileName: string): Promise<string | null> {
  try {
    const fs = require('expo-file-system/legacy') as {
      documentDirectory?: string | null
      getInfoAsync?: (uri: string) => Promise<{ exists?: boolean }>
    }
    const doc = typeof fs.documentDirectory === 'string' ? fs.documentDirectory : ''
    if (!doc || typeof fs.getInfoAsync !== 'function') return null
    const dirs = themeWorkspaceDirs()
    const uri = `${dirs.images}/${fileName}`
    const info = await fs.getInfoAsync(uri)
    if (info && info.exists === false) {
      return `Custom wallpaper "${fileName}" was not found in /workspace/moch-theme/images/; use wallpaper {"kind":"none"} or add the image there.`
    }
    return null
  } catch {
    return null
  }
}

function sameIconMap(a: Record<string, string>, b: Record<string, string>): boolean {
  const ak = Object.keys(a)
  const bk = Object.keys(b)
  if (ak.length !== bk.length) return false
  for (const key of ak) {
    if (a[key] !== b[key]) return false
  }
  return true
}

let extrasSyncSeq = 0

/**
 * Asynchronously realize custom workspace assets for a resolved theme:
 * load custom fonts, scan a custom icon pack, verify a custom wallpaper image.
 * Failures append descriptive warnings to `assetWarnings`; never throws.
 */
export async function syncThemeExtras(resolved: ResolvedTheme): Promise<void> {
  const seq = ++extrasSyncSeq
  const warnings: string[] = []
  let fontsChanged = false

  const customRefs: string[] = []
  for (const ref of [resolved.fonts.body, resolved.fonts.mono]) {
    if (typeof ref !== 'string' || !ref.startsWith('custom:fonts/')) continue
    if (!customRefs.includes(ref)) customRefs.push(ref)
  }
  for (const ref of customRefs) {
    const had = loadedCustomFonts.has(ref)
    let result: { ok: boolean; warning?: string }
    if (had) {
      result = { ok: true }
    } else {
      result = await ensureCustomFontLoaded(ref)
    }
    if (result.ok && !had && loadedCustomFonts.has(ref)) fontsChanged = true
    else if (!result.ok && result.warning) warnings.push(result.warning)
  }

  let pendingIconState: { pack: string; icons: Record<string, string> } | null = null
  const iconPack = resolved.icons.pack
  if (iconPack.startsWith('custom:icons/')) {
    const folder = iconPack.slice('custom:icons/'.length)
    const scanned = await scanCustomIconPack(folder)
    if (scanned.ok && scanned.icons) {
      if (customIconsState.pack !== iconPack || !sameIconMap(customIconsState.icons, scanned.icons)) {
        pendingIconState = { pack: iconPack, icons: scanned.icons }
      }
    } else {
      if (scanned.warning) warnings.push(scanned.warning)
      if (customIconsState.pack !== iconPack || Object.keys(customIconsState.icons).length > 0) {
        pendingIconState = { pack: iconPack, icons: {} }
      }
    }
  } else if (customIconsState.pack !== '') {
    pendingIconState = { pack: '', icons: {} }
  }

  if (resolved.wallpaper.kind === 'image') {
    const fileName = resolved.wallpaper.source.slice('custom:images/'.length)
    const warning = await checkCustomImageExists(fileName)
    if (warning) warnings.push(warning)
  }

  if (seq !== extrasSyncSeq) return
  let iconMapChanged = false
  if (pendingIconState) {
    if (
      customIconsState.pack !== pendingIconState.pack ||
      !sameIconMap(customIconsState.icons, pendingIconState.icons)
    ) {
      customIconsState.pack = pendingIconState.pack
      customIconsState.icons = pendingIconState.icons
      iconMapChanged = true
    }
  }
  assetWarnings.splice(0, assetWarnings.length, ...warnings)
  assetWarningsAtom.set([...warnings])
  if (fontsChanged || iconMapChanged) {
    if (fontsChanged) applyThemeFonts(T.fonts)
    themeVersion.set(themeVersion.get() + 1)
  }
}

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
