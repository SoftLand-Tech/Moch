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
  resolveTheme,
  validateThemePatch,
  contrastReport,
  applyResolvedTheme,
  getThemeById,
  upsertUserTheme,
  removeUserThemeFromLibrary,
  resetTheme,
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
  if (existing) return existing

  if (args.base !== undefined && typeof args.base !== 'string') {
    throw new Error('Invalid base: expected a theme id string.')
  }
  const asNew = validateAsNew(args.as_new)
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
    id: newDraftId(),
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
} = {}): { session: ThemeDraftSession; warnings: string[]; contrast: ContrastReport } {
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

  const nextColors = mergeColorPatch(current.colors, validated.colors)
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
  draftSessionAtom.set(next)
  const resolved = applySessionLive(next)
  void saveDraftBackup(next)
  const contrast = contrastReport(resolved)
  return { session: next, warnings: contrast.warnings, contrast }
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
export function applyThemeExtrasPatch(patch: {
  fonts?: Partial<ThemeFonts>
  wallpaper?: ThemeWallpaper
  icons?: Partial<ThemeIcons>
}): ThemeExtrasPatchResult {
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
  beginDraft()
  const result = patchDraft({
    fonts: patch.fonts,
    wallpaper: patch.wallpaper,
    icons: patch.icons,
  })
  const saved = saveDraft()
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
export function saveDraftAsDraft(
  args: { name?: string } = {},
): { id: string; theme: ThemeDefinition; updated: boolean } {
  const current = requireDraft()
  const meta = validateSaveMeta({ name: args.name })
  const session = withMetaOverride(current, meta)
  const editingId = session.editingId
  const existing = existingThemeForEdit(editingId)
  const updated = Boolean(editingId)
  const id = editingId ?? newUserThemeId()
  let status: ThemeStatus = 'draft'
  if (updated) {
    const original = editingTargetStatus(session, existing)
    status = original === 'published' ? 'published' : original === 'saved' ? 'saved' : 'draft'
  }
  const theme = finalizeUserTheme(session, status, id, existing)
  upsertUserTheme(theme)
  const restored = applyRestoredActive(session.previousActiveId)
  draftSessionAtom.set(null)
  void saveDraftBackup(null)
  void saveUserThemes()
  void persistActiveThemeId(restored.definition.id)
  return { id, theme, updated }
}

/**
 * Save the open draft as a saved theme, make it the active persisted theme,
 * keep it applied live, and close the session. For an in-place session the
 * existing theme id is updated (published stays published); a new draft gets a
 * new id with status 'saved'.
 */
export function saveDraft(
  args: { name?: string; description?: string; author?: string; tags?: string[] } = {},
): { id: string; theme: ThemeDefinition; updated: boolean } {
  const current = requireDraft()
  const meta = validateSaveMeta(args)
  const session = withMetaOverride(current, meta)
  const editingId = session.editingId
  const existing = existingThemeForEdit(editingId)
  const updated = Boolean(editingId)
  const id = editingId ?? newUserThemeId()
  const status: ThemeStatus =
    updated && editingTargetStatus(session, existing) === 'published' ? 'published' : 'saved'
  const theme = finalizeUserTheme(session, status, id, existing)
  upsertUserTheme(theme)
  applyResolvedTheme(resolveTheme(theme))
  themeId.set(id)
  draftSessionAtom.set(null)
  void saveDraftBackup(null)
  void saveUserThemes()
  void persistActiveThemeId(id)
  return { id, theme, updated }
}

/**
 * Publish the open draft locally into the user library (status 'published').
 * For an in-place session the same theme id is updated — no duplicate entry.
 * No network call: the shareable export is returned for the caller to share.
 */
export function publishDraft(
  args: { name?: string; description?: string; author?: string; tags?: string[] } = {},
): { id: string; theme: ThemeDefinition; exported: ThemeDefinition; updated: boolean } {
  const current = requireDraft()
  const meta = validateSaveMeta(args)
  const session = withMetaOverride(current, meta)
  const editingId = session.editingId
  const existing = existingThemeForEdit(editingId)
  const updated = Boolean(editingId)
  const id = editingId ?? newUserThemeId()
  const theme = finalizeUserTheme(session, 'published', id, existing)
  upsertUserTheme(theme)
  applyResolvedTheme(resolveTheme(theme))
  themeId.set(id)
  draftSessionAtom.set(null)
  void saveDraftBackup(null)
  void saveUserThemes()
  void persistActiveThemeId(id)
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

/** Discard the open draft and restore the previously active theme live. */
export function cancelDraft(): { restoredId: string; restoredName: string } {
  const current = requireDraft()
  const restored = applyRestoredActive(current.previousActiveId)
  draftSessionAtom.set(null)
  void saveDraftBackup(null)
  void persistActiveThemeId(restored.definition.id)
  return { restoredId: restored.definition.id, restoredName: restored.definition.name }
}

/**
 * Resume editing a theme:
 * - any existing theme (user-library saved/published/draft OR builtin) is
 *   edited IN PLACE — same id, name, metadata, status; builtin edits save as
 *   user overrides. Pass `as_new: true` to start a copy draft instead;
 * - if a draft is already open, that session is returned unchanged.
 */
export function resumeTheme(id: string, opts: { as_new?: boolean } = {}): ThemeDraftSession {
  const existing = draftSessionAtom.get()
  if (existing) return existing
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('A theme id is required. Call theme_list to see available themes.')
  }
  const asNew = validateAsNew(opts?.as_new)
  const wanted = id.trim()
  const base = getThemeById(wanted)
  if (!base) {
    throw new Error(`Unknown theme "${wanted}". Call theme_list to see available themes.`)
  }
  if (asNew === true) {
    return beginDraft({
      base: wanted,
      as_new: true,
      description: base.definition.description,
      author: base.definition.author,
      appearance: base.definition.appearance,
    })
  }
  return beginDraft({ base: wanted })
}

/** Remove a user theme from the library; on a builtin override this restores the shipped builtin. */
export function deleteUserTheme(id: string): void {
  const existing = userThemesAtom.get().find((t) => t.id === id)
  if (!existing) return
  if (isBuiltinThemeId(id)) {
    resetTheme(id)
    return
  }
  removeUserThemeFromLibrary(id)
  if (themeId.get() === id) {
    const fallback = getThemeById('mocheme') ?? resolveTheme(BUILTIN_THEMES[0])
    applyResolvedTheme(fallback)
    themeId.set(fallback.definition.id)
    void persistActiveThemeId(fallback.definition.id)
  }
  void saveUserThemes()
}

/** List summary of the current state for tools/tests. */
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
