/**
 * Agent-driven theme draft session engine.
 *
 * One open draft at a time lives in `draftSessionAtom` (declared in theme.ts
 * so theme lookups can see it). Draft mutations apply immediately to the live
 * `C`/`S` tokens through `applyResolvedTheme` — `useStyles` subscribers restyle
 * the app without a reload — while `themeId` keeps pointing at the persisted
 * active theme until the agent explicitly saves/publishes. Every mutation also
 * writes the backup to `hermes.theme.draft.v2` so a crash does not lose work.
 */
import {
  S,
  BUILTIN_THEMES,
  draftSessionAtom,
  newUserThemeId,
  stashOpenDraftForSwitch,
  resolveTheme,
  resolveThemeRef,
  validateThemePatch,
  contrastReport,
  applyResolvedTheme,
  getThemeById,
  upsertUserTheme,
  removeUserThemeFromLibrary,
  deleteTheme,
  recordThemeCommit,
  isBuiltinThemeId,
  normalizeWallpaper,
  listPublishedThemes,
  userThemesAtom,
  themeId,
  saveDraftBackup,
  saveUserThemes,
  persistActiveThemeId,
  draftSessionToDefinition,
  DEFAULT_THEME_FONTS,
  DEFAULT_THEME_ICONS,
  type Palette,
  type Shape,
  type ThemeAppearance,
  type ThemeDefinition,
  type ThemeDraftSession,
  type ThemeStatus,
  type ResolvedTheme,
  type ContrastReport,
  type ThemeFonts,
  type ThemeIcons,
  type ThemeWallpaper,
  type ThemeNudge,
} from './theme'

export type { ThemeDraftSession } from './theme'
export { draftSessionAtom } from './theme'
export { resetTheme } from './theme'

export const MAX_DRAFT_HISTORY = 100

// ── Small helpers ──────────────────────────────────────────────────────────

type DraftSnapshot = ThemeDraftSession['history'][number]

function clonePartial<T extends object>(obj: Partial<T> | undefined): Partial<T> {
  return obj ? ({ ...obj } as Partial<T>) : {}
}

function cloneTags(tags: string[] | undefined): string[] | undefined {
  return tags ? [...tags] : undefined
}

function cloneWallpaper(w: ThemeWallpaper | undefined): ThemeWallpaper {
  return normalizeWallpaper(w)
}

function cloneFonts(fonts: Partial<ThemeFonts> | undefined): ThemeFonts {
  return { ...DEFAULT_THEME_FONTS, ...fonts }
}

function cloneIcons(icons: Partial<ThemeIcons> | undefined): ThemeIcons {
  return { ...DEFAULT_THEME_ICONS, ...icons }
}

function snapshotOf(session: ThemeDraftSession): DraftSnapshot {
  return {
    colors: clonePartial<Palette>(session.colors),
    shapes: clonePartial<Shape>(session.shapes),
    fonts: cloneFonts(session.fonts),
    wallpaper: cloneWallpaper(session.wallpaper),
    icons: cloneIcons(session.icons),
    appearance: session.appearance,
    name: session.name,
    description: session.description,
    author: session.author,
    tags: cloneTags(session.tags),
  }
}

function newDraftId(): string {
  return `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function normalizeName(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new Error(`Invalid name: expected a string, got ${JSON.stringify(value)}.`)
  }
  const trimmed = value.trim()
  if (!trimmed) throw new Error('Invalid name: name cannot be empty.')
  return trimmed.slice(0, 80)
}

function normalizeText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${field}: expected a string, got ${JSON.stringify(value)}.`)
  }
  return value.trim().slice(0, 400)
}

function normalizeTags(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new Error('Invalid tags: expected an array of strings.')
  }
  return value.map((v) => (v as string).trim()).filter(Boolean).slice(0, 16)
}

function validateAppearance(value: unknown): ThemeAppearance | undefined {
  if (value === undefined) return undefined
  if (value !== 'dark' && value !== 'light') {
    throw new Error(`Invalid appearance: ${JSON.stringify(value)}. Expected "dark" or "light".`)
  }
  return value
}

function validateAsNew(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid as_new: expected a boolean, got ${JSON.stringify(value)}.`)
  }
  return value
}

function editingTargetStatus(
  session: ThemeDraftSession,
  existing: ThemeDefinition | undefined,
): ThemeStatus {
  return session.editingStatus ?? existing?.status ?? 'draft'
}

function existingThemeForEdit(editingId: string | undefined): ThemeDefinition | undefined {
  if (!editingId) return undefined
  const user = userThemesAtom.get().find((t) => t.id === editingId)
  if (user) return user
  return getThemeById(editingId)?.definition
}

function finalizeUserTheme(
  session: ThemeDraftSession,
  status: ThemeStatus,
  id: string,
  existing: ThemeDefinition | undefined,
): ThemeDefinition {
  const base = draftSessionToDefinition(session, status, id)
  const merged = existing
    ? {
        ...base,
        createdAt: existing.createdAt ?? base.createdAt,
        version: existing.version !== undefined ? existing.version + 1 : base.version,
        updatedAt: Date.now(),
      }
    : base
  const isOverride = isBuiltinThemeId(id)
  const out: ThemeDefinition = { ...merged, builtin: isOverride }
  if (isOverride) out.overridden = true
  else delete out.overridden
  return out
}

function openInPlaceSession(
  existing: ThemeDefinition,
  resolved: ResolvedTheme,
  activeId: string,
  overrides: {
    name?: string
    description?: string
    author?: string
    appearance?: ThemeAppearance
  } = {},
): ThemeDraftSession {
  const now = Date.now()
  const session: ThemeDraftSession = {
    id: existing.id,
    name: overrides.name ?? (existing.name || 'My theme'),
    description:
      overrides.description !== undefined ? overrides.description : existing.description,
    author: overrides.author !== undefined ? overrides.author : existing.author,
    tags: cloneTags(existing.tags),
    appearance: overrides.appearance ?? existing.appearance,
    basedOn: existing.basedOn,
    editingId: existing.id,
    editingStatus: existing.status,
    colors: { ...resolved.colors },
    shapes: { ...resolved.shapes },
    fonts: cloneFonts(resolved.fonts),
    wallpaper: cloneWallpaper(resolved.wallpaper),
    icons: cloneIcons(resolved.icons),
    revision: 1,
    history: [],
    cursor: 0,
    previousActiveId: activeId,
    createdAt: now,
    updatedAt: now,
  }
  session.history = [snapshotOf(session)]
  return session
}

export function openInPlaceDraft(id: string): ThemeDraftSession {
  const existing = draftSessionAtom.get()
  if (existing) return existing
  const resolvedId = resolveThemeRef(id) ?? id
  const base = getThemeById(resolvedId)
  if (!base) throw new Error(`Unknown theme "${resolvedId}".`)
  const activeId = themeId.get() || 'mocheme'
  const session = openInPlaceSession(base.definition, base, activeId, {
    name: base.definition.name,
    description: base.definition.description,
    author: base.definition.author,
    appearance: base.definition.appearance,
  })
  draftSessionAtom.set(session)
  applySessionLive(session)
  void saveDraftBackup(session)
  return session
}

function requireDraft(): ThemeDraftSession {
  const current = draftSessionAtom.get()
  if (!current) throw new Error('No theme draft is open. Call theme_begin first.')
  return current
}

export function resolveDraftSession(session: ThemeDraftSession): ResolvedTheme {
  const id = session.editingId ?? session.id
  return resolveTheme({
    schemaVersion: 1,
    id,
    name: session.name,
    description: session.description,
    author: session.author,
    tags: session.tags,
    appearance: session.appearance,
    status: 'draft',
    basedOn: session.basedOn,
    colors: { ...session.colors },
    shapes: { ...session.shapes },
    fonts: cloneFonts(session.fonts),
    wallpaper: cloneWallpaper(session.wallpaper),
    icons: cloneIcons(session.icons),
    builtin: isBuiltinThemeId(id),
  })
}

function applySessionLive(session: ThemeDraftSession): ResolvedTheme {
  const resolved = resolveDraftSession(session)
  applyResolvedTheme(resolved)
  return resolved
}

function restoreSnapshot(
  session: ThemeDraftSession,
  snap: DraftSnapshot,
  cursor: number,
): ThemeDraftSession {
  return {
    ...session,
    colors: clonePartial<Palette>(snap.colors),
    shapes: clonePartial<Shape>(snap.shapes),
    fonts: cloneFonts(snap.fonts ?? session.fonts),
    wallpaper: cloneWallpaper(snap.wallpaper ?? session.wallpaper),
    icons: cloneIcons(snap.icons ?? session.icons),
    appearance: snap.appearance,
    name: snap.name,
    description: snap.description,
    author: snap.author,
    tags: cloneTags(snap.tags),
    revision: session.revision + 1,
    cursor,
    updatedAt: Date.now(),
  }
}

function applyRestoredActive(id: string): ResolvedTheme {
  const resolved = getThemeById(id) ?? getThemeById('mocheme') ?? resolveTheme(BUILTIN_THEMES[0])
  applyResolvedTheme(resolved)
  themeId.set(resolved.definition.id)
  return resolved
}

// Seeded tokens whose *derived* companions should be recomputed when the seed
// is patched and the companion itself was not explicitly included in the patch.
const DERIVED_COMPANIONS: Partial<Record<keyof Palette, (keyof Palette)[]>> = {
  bg: ['bgCard', 'bgElev', 'bgRaised', 'bgHover', 'bgWell', 'inputBg', 'terminalBg'],
  text: ['textDim', 'textMuted', 'textFaint', 'border', 'borderSoft', 'borderStrong', 'thinkBorder', 'btnTint'],
  accent: ['accentSoft', 'accentLine', 'accentDark', 'accentText', 'onAccent'],
  red: ['redSoft', 'redBorder', 'onDanger'],
  amber: ['amberSoft', 'amberBorder'],
  green: ['greenTint', 'greenBorder', 'terminalBorder', 'terminalHairline'],
  greenSoft: ['greenTint', 'greenBorder', 'terminalBorder', 'terminalHairline'],
}

/**
 * Merge a validated color patch over a base palette, dropping derived
 * companion tokens that were not explicitly included so `resolveTheme`
 * recomputes them from the patched seed colors.
 */
export function mergeColorPatch(
  base: Partial<Palette>,
  patch: Partial<Palette>,
): Partial<Palette> {
  const next: Partial<Palette> = { ...base }
  const supplied = patch as Record<string, string>
  for (const seed of Object.keys(supplied) as (keyof Palette)[]) {
    for (const companion of DERIVED_COMPANIONS[seed] ?? []) {
      if (!Object.prototype.hasOwnProperty.call(supplied, companion)) {
        delete next[companion]
      }
    }
  }
  Object.assign(next, patch)
  return next
}

export interface ThemeTokenDiff {
  colors: Record<string, { from: string | null; to: string | null }>
  shapes: Record<string, { from: number | boolean | string | null; to: number | boolean | string | null }>
  fonts: Record<string, { from: string | number | null; to: string | number | null }>
  icons: Record<string, { from: string | null; to: string | null }>
  wallpaper?: { from: ThemeWallpaper; to: ThemeWallpaper }
}

/** Plain diff between two resolved themes (used for `theme_patch` responses). */
export function diffResolvedThemes(before: ResolvedTheme, after: ResolvedTheme): ThemeTokenDiff {
  const colors: ThemeTokenDiff['colors'] = {}
  for (const key of Object.keys(after.colors) as (keyof Palette)[]) {
    if (before.colors[key] !== after.colors[key]) {
      colors[key] = { from: before.colors[key] ?? null, to: after.colors[key] ?? null }
    }
  }
  const shapes: ThemeTokenDiff['shapes'] = {}
  for (const key of Object.keys(after.shapes) as (keyof Shape)[]) {
    if (before.shapes[key] !== after.shapes[key]) {
      shapes[key] = {
        from: (before.shapes[key] as number | boolean | string | undefined) ?? null,
        to: (after.shapes[key] as number | boolean | string | undefined) ?? null,
      }
    }
  }
  const fonts: ThemeTokenDiff['fonts'] = {}
  for (const key of Object.keys(after.fonts) as (keyof ThemeFonts)[]) {
    if (before.fonts[key] !== after.fonts[key]) {
      fonts[key] = { from: before.fonts[key] ?? null, to: after.fonts[key] ?? null }
    }
  }
  const icons: ThemeTokenDiff['icons'] = {}
  if (before.icons.pack !== after.icons.pack) {
    icons.pack = { from: before.icons.pack, to: after.icons.pack }
  }
  const out: ThemeTokenDiff = { colors, shapes, fonts, icons }
  if (JSON.stringify(before.wallpaper) !== JSON.stringify(after.wallpaper)) {
    out.wallpaper = {
      from: cloneWallpaper(before.wallpaper),
      to: cloneWallpaper(after.wallpaper),
    }
  }
  return out
}

// ── Lifecycle ──────────────────────────────────────────────────────────────

/**
 * Open a draft session (or return the existing one — one draft at a time).
 * Any existing theme (user library OR builtin) is edited in place by default:
 * same id, name, metadata and status, applied live. Builtin edits become user
 * overrides when saved. Pass `as_new: true` to start a copy draft with a new
 * id and a "Remix" name instead. Persists the backup.
 */
export function createDraft(args: {
  name?: string
  base?: string
  description?: string
  author?: string
  appearance?: ThemeAppearance
  if_open?: 'stash' | 'error' | 'discard'
} = {}): ThemeDraftSession {
  const ifOpen = args.if_open ?? 'stash'
  const open = draftSessionAtom.get()
  if (open) {
    if (ifOpen === 'error') throw new Error('draft_open')
    if (ifOpen === 'discard') {
      draftSessionAtom.set(null)
      void saveDraftBackup(null)
    } else {
      stashOpenDraftForSwitch()
    }
  }
  const baseRef = args.base ? (resolveThemeRef(args.base) ?? args.base) : undefined
  return beginDraft({
    base: baseRef,
    name: args.name,
    description: args.description,
    author: args.author,
    appearance: args.appearance,
    as_new: true,
  })
}

export function editDraft(
  args:
    | string
    | {
        id: string
        as_copy?: boolean
        if_open?: 'stash' | 'error' | 'discard'
      },
): ThemeDraftSession {
  const opts = typeof args === 'string' ? { id: args } : args
  const ifOpen = opts.if_open ?? 'stash'
  const resolvedId = resolveThemeRef(opts.id) ?? opts.id
  const open = draftSessionAtom.get()
  // same-target open draft resumes
  if (open && (open.editingId === resolvedId || open.id === resolvedId)) {
    return open
  }
  if (open) {
    if (ifOpen === 'error') throw new Error('draft_open')
    if (ifOpen === 'discard') {
      draftSessionAtom.set(null)
      void saveDraftBackup(null)
    } else {
      stashOpenDraftForSwitch()
    }
  }
  if (opts.as_copy) {
    return beginDraft({ base: resolvedId, as_new: true })
  }
  return openInPlaceDraft(resolvedId)
}

export function beginDraft(
  args: {
    base?: string
    name?: string
    description?: string
    author?: string
    appearance?: ThemeAppearance
    as_new?: boolean
  } = {},
): ThemeDraftSession {
  const existing = draftSessionAtom.get()
  const asNew = validateAsNew(args.as_new)
  // Compatibility behavior for internal callers: without as_new this edits the
  // active/base theme in place; with as_new it starts a copy. The agent-facing
  // safe default is createDraft(), and existing-theme edits go through editDraft().
  if (existing) {
    if (asNew === true) stashOpenDraftForSwitch()
    else return existing
  }

  if (args.base !== undefined && typeof args.base !== 'string') {
    throw new Error('Invalid base: expected a theme id string.')
  }
  const activeId = themeId.get() || 'mocheme'
  const requestedBase = args.base?.trim()
  let baseResolved: ResolvedTheme | null
  if (requestedBase) {
    baseResolved = getThemeById(requestedBase)
    if (!baseResolved) {
      throw new Error(`Unknown base theme "${requestedBase}". Call theme_list to see available themes.`)
    }
  } else {
    baseResolved = getThemeById(activeId) ?? getThemeById('mocheme') ?? resolveTheme(BUILTIN_THEMES[0])
  }
  const appearanceOverride = validateAppearance(args.appearance)
  const baseDef = baseResolved.definition

  if (asNew !== true) {
    const session = openInPlaceSession(baseDef, baseResolved, activeId, {
      name: normalizeName(args.name),
      description:
        args.description !== undefined ? normalizeText(args.description, 'description') : undefined,
      author: args.author !== undefined ? normalizeText(args.author, 'author') : undefined,
      appearance: appearanceOverride,
    })
    draftSessionAtom.set(session)
    applySessionLive(session)
    void saveDraftBackup(session)
    return session
  }

  const appearance = appearanceOverride ?? baseDef.appearance
  const name = normalizeName(args.name) ?? `${baseDef.name || 'My theme'} Remix`
  const description = normalizeText(args.description, 'description')
  const author = normalizeText(args.author, 'author')
  const now = Date.now()

  const session: ThemeDraftSession = {
    id: newUserThemeId('custom'),
    name,
    description,
    author,
    tags: undefined,
    appearance,
    basedOn: baseDef.id,
    colors: { ...baseResolved.colors },
    shapes: { ...baseResolved.shapes },
    fonts: cloneFonts(baseResolved.fonts),
    wallpaper: cloneWallpaper(baseResolved.wallpaper),
    icons: cloneIcons(baseResolved.icons),
    revision: 1,
    history: [],
    cursor: 0,
    previousActiveId: activeId,
    createdAt: now,
    updatedAt: now,
  }
  session.history = [snapshotOf(session)]
  draftSessionAtom.set(session)
  applySessionLive(session)
  void saveDraftBackup(session)
  return session
}

// ── Perceptual nudges ──────────────────────────────────────────────────────

function clampStep(value: unknown, name: string): number {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid nudge ${name}: expected a number from -5 to 5.`)
  }
  return Math.max(-5, Math.min(5, Math.round(value)))
}

function hexToHsl(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  const r = ((n >> 16) & 255) / 255
  const g = ((n >> 8) & 255) / 255
  const b = (n & 255) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  return [h / 6, s, l]
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 1) + 1) % 1
  const sat = Math.max(0, Math.min(1, s))
  const lig = Math.max(0, Math.min(1, l))
  const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat
  const p = 2 * lig - q
  const channel = (t: number) => {
    const x = ((t % 1) + 1) % 1
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6
    return p
  }
  const to = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0')
  return `#${to(channel(hue + 1 / 3))}${to(channel(hue))}${to(channel(hue - 1 / 3))}`
}

function shiftHex(hex: string, dh: number, ds: number, dl: number): string {
  const hsl = hexToHsl(hex)
  if (!hsl) return hex
  return hslToHex(hsl[0] + dh / 360, hsl[1] + ds, hsl[2] + dl)
}

/** Apply a small perceptual nudge to a palette; returns only changed tokens. */
export function applyThemeNudge(colors: Partial<Palette>, nudge: ThemeNudge | undefined): Partial<Palette> {
  if (!nudge) return {}
  const out: Partial<Palette> = {}
  const warm = clampStep(nudge.warmer, 'warmer') - clampStep(nudge.cooler, 'cooler')
  const light = clampStep(nudge.lighter, 'lighter') - clampStep(nudge.darker, 'darker')
  const soft = clampStep(nudge.softer, 'softer') - clampStep(nudge.more_contrast, 'more_contrast')
  const calm = clampStep(nudge.calmer, 'calmer')
  if (colors.accent && (warm || soft || calm)) {
    out.accent = shiftHex(colors.accent, warm * 4, -(soft * 0.05 + calm * 0.04), 0)
  }
  if (colors.bg && light) {
    out.bg = shiftHex(colors.bg, 0, -Math.abs(light) * 0.01, light * 0.025)
  }
  if (colors.text && soft < 0) {
    // more_contrast: push text away from the background in lightness.
    const hsl = hexToHsl(colors.text)
    if (hsl) out.text = hslToHex(hsl[0], hsl[1], Math.max(0, Math.min(1, hsl[2] + (hsl[2] > 0.5 ? 0.04 : -0.04) * Math.abs(soft))))
  }
  return out
}

/**
 * Patch the open draft. Validates before mutating, rejects stale `base_rev`
 * with a revision-conflict error, recomputes derived tokens, pushes an undo
 * snapshot, applies live, persists, and returns contrast warnings.
 */
export function patchDraft(args: {
  base_rev?: number
  colors?: Partial<Palette>
  shapes?: Partial<Shape>
  fonts?: Partial<ThemeFonts>
  wallpaper?: ThemeWallpaper
  icons?: Partial<ThemeIcons>
  appearance?: ThemeAppearance
  name?: string
  description?: string
  author?: string
  tags?: string[]
  nudge?: ThemeNudge
} = {}): { session: ThemeDraftSession; warnings: string[]; contrast: ContrastReport; autoAdjusted: string[] } {
  const current = requireDraft()
  if (args.base_rev !== undefined && args.base_rev !== null) {
    if (typeof args.base_rev !== 'number' || !Number.isFinite(args.base_rev) || Math.floor(args.base_rev) !== args.base_rev) {
      throw new Error(`Invalid base_rev: expected an integer revision, got ${JSON.stringify(args.base_rev)}.`)
    }
    if (args.base_rev !== current.revision) {
      throw new Error(
        `revision conflict: current revision is ${current.revision}. Call theme_get_state and retry with base_rev ${current.revision}.`,
      )
    }
  }
  const validated = validateThemePatch({
    colors: args.colors as Record<string, unknown> | undefined,
    shapes: args.shapes as Record<string, unknown> | undefined,
    appearance: args.appearance,
    fonts: args.fonts as unknown,
    wallpaper: args.wallpaper as unknown,
    icons: args.icons as unknown,
  })
  const name = normalizeName(args.name)
  const description = normalizeText(args.description, 'description')
  const author = normalizeText(args.author, 'author')
  const tags = normalizeTags(args.tags)

  const nudgedColors = applyThemeNudge(current.colors, args.nudge)
  const nextColors = mergeColorPatch({ ...current.colors, ...nudgedColors }, validated.colors)
  const nextShapes: Partial<Shape> = { ...current.shapes, ...validated.shapes }
  const nextFonts: ThemeFonts = { ...current.fonts, ...(validated.fonts ?? {}) }
  const nextWallpaper: ThemeWallpaper = validated.wallpaper
    ? normalizeWallpaper(validated.wallpaper)
    : normalizeWallpaper(current.wallpaper)
  const nextIcons: ThemeIcons = { ...current.icons, ...(validated.icons ?? {}) }
  const nextAppearance = validated.appearance ?? current.appearance

  const nextSnapshot: DraftSnapshot = {
    colors: clonePartial<Palette>(nextColors),
    shapes: clonePartial<Shape>(nextShapes),
    fonts: cloneFonts(nextFonts),
    wallpaper: cloneWallpaper(nextWallpaper),
    icons: cloneIcons(nextIcons),
    appearance: nextAppearance,
    name: name ?? current.name,
    description: description ?? current.description,
    author: author ?? current.author,
    tags: cloneTags(tags ?? current.tags),
  }
  let history = current.history.slice(0, current.cursor + 1)
  history.push(nextSnapshot)
  if (history.length > MAX_DRAFT_HISTORY) {
    history = history.slice(history.length - MAX_DRAFT_HISTORY)
  }
  const next: ThemeDraftSession = {
    ...current,
    name: nextSnapshot.name,
    description: nextSnapshot.description,
    author: nextSnapshot.author,
    tags: cloneTags(nextSnapshot.tags),
    appearance: nextAppearance,
    colors: nextColors,
    shapes: nextShapes,
    fonts: nextFonts,
    wallpaper: nextWallpaper,
    icons: nextIcons,
    revision: current.revision + 1,
    history,
    cursor: history.length - 1,
    updatedAt: Date.now(),
  }
  // Validate before applying: a catastrophic text/background pair must never
  // reach the live UI, even temporarily.
  const candidate = resolveDraftSession(next)
  const candidateContrast = contrastReport(candidate)
  const catastrophic = candidateContrast.pairs.find((pair) => {
    if (pair.label === 'text/bg' || pair.label === 'text/bgCard') {
      return pair.ratio === null || pair.ratio < 2
    }
    if (pair.label === 'userText/userBubble') {
      return pair.ratio === null || pair.ratio < 1.5
    }
    return false
  })
  if (catastrophic) {
    const detail =
      catastrophic.ratio === null
        ? `${catastrophic.label} uses transparency, so its contrast cannot be measured; the text and background must be opaque.`
        : `${catastrophic.label} contrast would be ${catastrophic.ratio.toFixed(2)}:1, which makes text unreadable. Adjust the text or surface colors first.`
    throw new Error(`Refusing to apply this change: ${detail}`)
  }
  draftSessionAtom.set(next)
  const resolved = applySessionLive(next)
  void saveDraftBackup(next)
  const contrast = contrastReport(resolved)
  return { session: next, warnings: contrast.warnings, contrast, autoAdjusted: [] as string[] }
}

export interface ThemeExtrasPatchResult {
  /** True when no draft was open and the patch was persisted immediately. */
  saved: boolean
  session: ThemeDraftSession
  theme?: ThemeDefinition
}

/**
 * Apply a fonts/wallpaper/icons patch from the in-app Customize sheet.
 *
 * - If a draft is already open (agent or previous Customize edit), patch it and
 *   keep the draft open so the draft bar remains available.
 * - Otherwise open an in-place draft for the active theme, patch it, then save
 *   it: builtins are stored as user overrides under the same id; user themes
 *   update in place. Validation errors throw before any draft is opened.
 */
export async function applyThemeExtrasPatch(patch: {
  fonts?: Partial<ThemeFonts>
  wallpaper?: ThemeWallpaper
  icons?: Partial<ThemeIcons>
}): Promise<ThemeExtrasPatchResult> {
  validateThemePatch({
    fonts: patch.fonts as unknown,
    wallpaper: patch.wallpaper as unknown,
    icons: patch.icons as unknown,
  })
  if (draftSessionAtom.get()) {
    const result = patchDraft({
      fonts: patch.fonts,
      wallpaper: patch.wallpaper,
      icons: patch.icons,
    })
    return { saved: false, session: result.session }
  }
  const activeId = themeId.get() || 'mocheme'
  editDraft({ id: activeId })
  const result = patchDraft({
    fonts: patch.fonts,
    wallpaper: patch.wallpaper,
    icons: patch.icons,
  })
  const saved = await saveDraft()
  return { saved: true, session: result.session, theme: saved.theme }
}

/** Step back one snapshot in the draft history. */
export function undoDraft(): ThemeDraftSession {
  const current = requireDraft()
  if (current.cursor <= 0) {
    throw new Error('Nothing to undo — the draft is already at its earliest snapshot.')
  }
  const cursor = current.cursor - 1
  const next = restoreSnapshot(current, current.history[cursor], cursor)
  draftSessionAtom.set(next)
  applySessionLive(next)
  void saveDraftBackup(next)
  return next
}

/** Step forward one snapshot in the draft history. */
export function redoDraft(): ThemeDraftSession {
  const current = requireDraft()
  if (current.cursor >= current.history.length - 1) {
    throw new Error('Nothing to redo — the draft is already at its latest snapshot.')
  }
  const cursor = current.cursor + 1
  const next = restoreSnapshot(current, current.history[cursor], cursor)
  draftSessionAtom.set(next)
  applySessionLive(next)
  void saveDraftBackup(next)
  return next
}

function withMetaOverride(
  session: ThemeDraftSession,
  meta: { name?: string; description?: string; author?: string; tags?: string[] },
): ThemeDraftSession {
  return {
    ...session,
    name: meta.name ?? session.name,
    description: meta.description ?? session.description,
    author: meta.author ?? session.author,
    tags: meta.tags !== undefined ? cloneTags(meta.tags) : cloneTags(session.tags),
    updatedAt: Date.now(),
  }
}

function validateSaveMeta(args: { name?: string; description?: string; author?: string; tags?: string[] }): {
  name?: string
  description?: string
  author?: string
  tags?: string[]
} {
  return {
    name: normalizeName(args.name),
    description: normalizeText(args.description, 'description'),
    author: normalizeText(args.author, 'author'),
    tags: normalizeTags(args.tags),
  }
}

/**
 * Save the open draft into the theme library and restore the previously active
 * theme live, closing the session. For an in-place session the edited theme is
 * updated in place preserving its status (published stays published, saved
 * stays saved, draft stays draft); a new draft gets a new id with status
 * 'draft'.
 */
export async function saveDraftAsDraft(
  args: { name?: string } = {},
): Promise<{ id: string; theme: ThemeDefinition; updated: boolean }> {
  const current = requireDraft()
  const meta = validateSaveMeta({ name: args.name })
  const session = withMetaOverride(current, meta)
  // An in-place "save as draft" must never overwrite the target: fork a new
  // draft copy. A genuinely new draft keeps its stable creation id.
  const id = session.editingId ? newUserThemeId('draft') : session.id
  const theme = finalizeUserTheme(session, 'draft', id, undefined)
  upsertUserTheme(theme)
  try {
    await saveUserThemes()
  } catch (error) {
    applySessionLive(session)
    throw error
  }
  draftSessionAtom.set(null)
  const restored = applyRestoredActive(session.previousActiveId)
  await persistActiveThemeId(restored.definition.id)
  await saveDraftBackup(null)
  return { id, theme, updated: false }
}

/**
 * Save the open draft as a saved theme, make it the active persisted theme,
 * keep it applied live, and close the session. For an in-place session the
 * existing theme id is updated (published stays published); a new draft keeps
 * its stable creation id with status 'saved'.
 */
export async function saveDraft(
  args: { name?: string; description?: string; author?: string; tags?: string[]; activate?: boolean } = {},
): Promise<{ id: string; theme: ThemeDefinition; updated: boolean }> {
  const current = requireDraft()
  const meta = validateSaveMeta(args)
  const session = withMetaOverride(current, meta)
  const editingId = session.editingId
  const existing = existingThemeForEdit(editingId)
  const updated = Boolean(editingId)
  const nonActiveInPlace = updated && editingId !== session.previousActiveId
  const shouldActivate = args.activate === true || !nonActiveInPlace
  const id = editingId ?? session.id
  const status: ThemeStatus =
    updated && editingTargetStatus(session, existing) === 'published' ? 'published' : 'saved'
  const theme = finalizeUserTheme(session, status, id, existing)
  const beforeLibrary = userThemesAtom.get().find((t) => t.id === id) ?? null
  const restoreTheme =
    existing ??
    getThemeById(session.previousActiveId)?.definition ??
    resolveTheme(BUILTIN_THEMES[0]).definition
  upsertUserTheme(theme)
  try {
    await saveUserThemes()
  } catch (error) {
    applySessionLive(session)
    throw error
  }
  draftSessionAtom.set(null)
  if (shouldActivate) {
    applyResolvedTheme(resolveTheme(theme))
    themeId.set(id)
  } else {
    // keep previous active live
    applyRestoredActive(session.previousActiveId)
  }
  await persistActiveThemeId(shouldActivate ? id : session.previousActiveId)
  await saveDraftBackup(null)
  recordThemeCommit(beforeLibrary, restoreTheme, theme, session.previousActiveId)
  return { id, theme, updated }
}

/**
 * Publish the open draft locally into the user library (status 'published').
 * For an in-place session the same theme id is updated — no duplicate entry.
 * No network call: the shareable export is returned for the caller to share.
 */
export async function publishDraft(
  args: { name?: string; description?: string; author?: string; tags?: string[] } = {},
): Promise<{ id: string; theme: ThemeDefinition; exported: ThemeDefinition; updated: boolean }> {
  const current = requireDraft()
  const meta = validateSaveMeta(args)
  const session = withMetaOverride(current, meta)
  const editingId = session.editingId
  const existing = existingThemeForEdit(editingId)
  const updated = Boolean(editingId)
  const id = editingId ?? session.id
  const theme = finalizeUserTheme(session, 'published', id, existing)
  const beforeLibrary = userThemesAtom.get().find((t) => t.id === id) ?? null
  const restoreTheme =
    existing ??
    getThemeById(session.previousActiveId)?.definition ??
    resolveTheme(BUILTIN_THEMES[0]).definition
  upsertUserTheme(theme)
  try {
    await saveUserThemes()
  } catch (error) {
    applySessionLive(session)
    throw error
  }
  applyResolvedTheme(resolveTheme(theme))
  themeId.set(id)
  await persistActiveThemeId(id)
  draftSessionAtom.set(null)
  await saveDraftBackup(null)
  recordThemeCommit(beforeLibrary, restoreTheme, theme, session.previousActiveId)
  const exported: ThemeDefinition = {
    ...theme,
    colors: { ...(theme.colors as Palette) },
    shapes: { ...(theme.shapes as Shape) },
    fonts: theme.fonts ? { ...theme.fonts } : undefined,
    wallpaper: theme.wallpaper ? cloneWallpaper(theme.wallpaper) : undefined,
    icons: theme.icons ? { ...theme.icons } : undefined,
  }
  return { id, theme, exported, updated }
}

/** Mark an existing user theme (saved or draft) as published without editing it. */
export async function publishTheme(id: string): Promise<{ id: string; theme: ThemeDefinition; updated: boolean }> {
  const resolvedId = resolveThemeRef(id) ?? id
  const open = draftSessionAtom.get()
  if (open && (open.editingId === resolvedId || open.id === resolvedId)) {
    throw new Error('Finish the current draft first (Keep changes or Discard), then publish.')
  }
  const existing = userThemesAtom.get().find((t) => t.id === resolvedId)
  if (!existing) throw new Error(`Unknown user theme "${resolvedId}".`)
  const theme: ThemeDefinition = {
    ...existing,
    status: 'published',
    updatedAt: Date.now(),
    version: (existing.version ?? 1) + 1,
  }
  upsertUserTheme(theme)
  await saveUserThemes()
  if (themeId.get() === resolvedId) applyResolvedTheme(resolveTheme(theme))
  return { id: resolvedId, theme, updated: true }
}

export async function commitDraft(args: { as: 'draft' | 'active' | 'published'; name?: string; description?: string; author?: string; tags?: string[]; activate?: boolean }): Promise<any> {
  if (args.as === 'draft') return saveDraftAsDraft({ name: args.name })
  if (args.as === 'published') return publishDraft({ name: args.name, description: args.description, author: args.author, tags: args.tags })
  return saveDraft({ name: args.name, description: args.description, author: args.author, tags: args.tags, activate: args.activate })
}

/** Discard the open draft and restore the previously active theme live. */
export async function cancelDraft(): Promise<{ restoredId: string; restoredName: string }> {
  const current = requireDraft()
  draftSessionAtom.set(null)
  const restored = applyRestoredActive(current.previousActiveId)
  await persistActiveThemeId(restored.definition.id)
  await saveDraftBackup(null)
  return { restoredId: restored.definition.id, restoredName: restored.definition.name }
}

/**
 * Resume editing a theme:
 * - any existing theme (user-library saved/published/draft OR builtin) is
 *   edited IN PLACE — same id, name, metadata, status; builtin edits save as
 *   user overrides. Pass `as_new: true` to start a copy draft instead;
 * - if a draft is already open, that session is returned unchanged.
 */
export function deleteUserTheme(id: string): void {
  const resolvedId = resolveThemeRef(id) ?? id
  deleteTheme(resolvedId)
}

export const resumeTheme = editDraft
export const beginDraftAlias = beginDraft
export function listThemeSummaries(): {
  published: ThemeDefinition[]
  saved: ThemeDefinition[]
  drafts: ThemeDefinition[]
} {
  return {
    published: listPublishedThemes(),
    saved: userThemesAtom.get().filter((t) => t.status === 'saved'),
    drafts: userThemesAtom.get().filter((t) => t.status === 'draft'),
  }
}
