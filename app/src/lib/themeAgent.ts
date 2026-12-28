/**
 * JS side of the host-side `moch-theme` MCP server (Rust ↔ Kotlin ↔ RN).
 *
 * The Rust MCP server sends `{"tool": string, "args": object}` over the native
 * theme bridge; Kotlin emits a `mochThemeRpc` event `{id, payload}` and waits
 * for `ThemeBridge.reply(id, responseJson)`. This module decodes the request,
 * runs the draft-session engine synchronously (live `C`/`S` tokens restyle via
 * `useStyles`), and returns `{"text": string, "is_error": boolean}`.
 *
 * No react-native imports at module scope (same contract as browserRelay.ts):
 * the native module and emitter resolve lazily so Node tests can inject fakes.
 */
import {
  C,
  S,
  BUILTIN_THEMES,
  themeId,
  draftSessionAtom,
  getThemeById,
  resolveTheme,
  validateThemePatch,
  contrastReport,
  listPublishedThemes,
  listSavedThemes,
  listDraftThemes,
  isThemeOverridden,
  isBuiltinThemeId,
  resetTheme,
  deleteTheme,
  applyThemeById,
  duplicateTheme,
  resolveThemeRef,
  undoLastThemeCommit,
  redoLastThemeCommit,
  flushThemeExtras,
  assetWarnings,
  BUNDLED_FONT_IDS,
  THEME_STYLE_PRESETS,
  getStylePreset,
  BUNDLED_BODY_FONT_IDS,
  BUNDLED_MONO_FONT_IDS,
  WALLPAPER_PRESET_IDS,
  FONT_SCALE_MIN,
  FONT_SCALE_MAX,
  WALLPAPER_DEFAULT_SHADE,
  WALLPAPER_DEFAULT_OPACITY,
  WALLPAPER_SHADE_MIN,
  WALLPAPER_SHADE_MAX,
  WALLPAPER_OPACITY_MIN,
  WALLPAPER_OPACITY_MAX,
  type Palette,
  type Shape,
  type ThemeFonts,
  type ThemeIcons,
  type ThemeWallpaper,
  type ThemeNudge,
  type ThemeDefinition,
  type ThemeDraftSession,
  type ThemeAppearance,
  type ResolvedTheme,
  type ContrastReport,
} from './theme'
import {
  createDraft,
  editDraft,
  commitDraft,
  patchDraft,
  undoDraft,
  redoDraft,
  saveDraft,
  saveDraftAsDraft,
  publishDraft,
  cancelDraft,
  resumeTheme,
  resolveDraftSession,
  diffResolvedThemes,
  mergeColorPatch,
} from './themeDraft'

export const THEME_RPC_EVENT = 'mochThemeRpc'

export const THEME_TOOL_NAMES = [
  'theme_get_state',
  'theme_create',
  'theme_edit',
  'theme_suggest',
  'theme_critique',
  'theme_preview',
  'theme_begin',
  'theme_patch',
  'theme_undo',
  'theme_redo',
  'theme_validate',
  'theme_commit',
  'theme_save',
  'theme_save_draft',
  'theme_publish',
  'theme_cancel',
  'theme_apply',
  'theme_duplicate',
  'theme_delete',
  'theme_resume',
  'theme_list',
  'theme_reset',
] as const

type ThemeBridgeModule = {
  reply(id: string, responseJson: string): void
}

type EmitterLike = {
  addListener(name: string, cb: (e: any) => void): { remove(): void }
}

export interface ThemeRpcEnvelope {
  text: string
  is_error: boolean
}

let moduleOverride: ThemeBridgeModule | null = null
let emitterOverride: EmitterLike | null = null
let cachedModule: ThemeBridgeModule | null = null
let listenerSub: { remove(): void } | null = null

/** Test seam — inject a fake native module (+ fake DeviceEventEmitter). */
export function _useThemeAgentForTests(m: ThemeBridgeModule | null, e?: EmitterLike | null) {
  moduleOverride = m
  cachedModule = null
  emitterOverride = e ?? null
  listenerSub?.remove()
  listenerSub = null
  if (emitterOverride) initThemeAgentBridge()
}

function resolveNativeBridge(): ThemeBridgeModule | null {
  if (moduleOverride) return moduleOverride
  if (cachedModule) return cachedModule
  try {
    const rn = require('react-native') as { NativeModules?: Record<string, unknown> }
    const candidate = rn?.NativeModules?.ThemeBridge as ThemeBridgeModule | undefined
    if (candidate && typeof candidate.reply === 'function') {
      cachedModule = candidate
      return candidate
    }
  } catch {
    // Node / partial RN surface.
  }
  return null
}

function resolveDeviceEventEmitter(): EmitterLike | null {
  try {
    const rn = require('react-native') as { DeviceEventEmitter?: EmitterLike }
    return rn?.DeviceEventEmitter ?? null
  } catch {
    return null
  }
}

/** Arm exactly one `mochThemeRpc` listener for the process lifetime. */
export function initThemeAgentBridge(): void {
  if (listenerSub) return
  try {
    const emitter = emitterOverride ?? resolveDeviceEventEmitter()
    if (!emitter) return
    listenerSub = emitter.addListener(THEME_RPC_EVENT, onThemeRpcEvent)
  } catch {
    // Stay unarmed; retry on the next init call.
  }
}

/** Listener entry point. Never throws out of the event callback. */
function onThemeRpcEvent(raw: unknown) {
  try {
    if (!raw || typeof raw !== 'object') return
    const rec = raw as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id : ''
    if (!id) return
    const payload =
      typeof rec.payload === 'string'
        ? rec.payload
        : rec.payload && typeof rec.payload === 'object'
          ? JSON.stringify(rec.payload)
          : ''
    void (async () => {
      const envelope = await handleThemeRpcPayload(payload)
      const responseJson = JSON.stringify({ text: envelope.text, is_error: envelope.is_error })
      try {
        const bridge = resolveNativeBridge()
        if (bridge) bridge.reply(id, responseJson)
      } catch {
        // ignore
      }
    })()
  } catch {
    // Listener must never throw into the native emitter.
  }
}

// ── Tool dispatch ──────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function asArgs(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) {
    throw new Error('Invalid args: expected a JSON object.')
  }
  return raw
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${key}: expected a string, got ${JSON.stringify(value)}.`)
  }
  return value
}

function optBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid ${key}: expected a boolean, got ${JSON.stringify(value)}.`)
  }
  return value
}

function summarizeTheme(def: ThemeDefinition) {
  return {
    id: def.id,
    name: def.name,
    description: def.description ?? '',
    author: def.author ?? '',
    appearance: def.appearance,
    builtin: Boolean(def.builtin),
    overridden: isThemeOverridden(def.id),
    hasWallpaper: (def.wallpaper?.kind ?? 'none') !== 'none',
  }
}

function activeResolved(): ResolvedTheme {
  const activeId = themeId.get() || 'mocheme'
  return getThemeById(activeId) ?? getThemeById('mocheme') ?? resolveTheme(BUILTIN_THEMES[0])
}

const LEGACY_COLOR_TOKENS = new Set(['assistantBubble', 'thinkBorder', 'lav', 'cyan'])
const LEGACY_SHAPE_TOKENS = new Set([
  'assistantCard', 'assistantAvatar', 'trayHeader', 'dashedThinking',
  'drawerRoundedCap', 'modelChipTint', 'askPlaceholder', 'mochiIcons',
])
const PALETTE_TOKENS = Object.keys(C).filter((key) => !LEGACY_COLOR_TOKENS.has(key))
const SHAPE_TOKENS = Object.keys(S).filter((key) => !LEGACY_SHAPE_TOKENS.has(key))

const SHAPE_LIMITS = {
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
  askPlaceholder: 'string, max 80 chars',
  booleans: [
    'assistantCard',
    'assistantAvatar',
    'trayHeader',
    'dashedThinking',
    'drawerRoundedCap',
    'modelChipTint',
    'mochiIcons',
  ],
}

function editingInfo(open: ThemeDraftSession | null): {
  id: string
  name: string
  status: 'published' | 'saved' | 'draft'
  in_place: boolean
  builtin: boolean
  overridden: boolean
} | null {
  if (!open || !open.editingId) return null
  const target = getThemeById(open.editingId)
  return {
    id: open.editingId,
    name: target?.definition.name ?? open.name,
    status: open.editingStatus ?? target?.definition.status ?? 'draft',
    in_place: true,
    builtin: isBuiltinThemeId(open.editingId),
    overridden: isThemeOverridden(open.editingId),
  }
}

function describeSessionStart(session: ThemeDraftSession, hadDraft: boolean): string {
  if (hadDraft) {
    return 'A theme draft was already open, so it was resumed instead of starting a second one.'
  }
  if (session.editingId) {
    if (isBuiltinThemeId(session.editingId)) {
      return `Editing theme "${session.name}" in place — changes update the same theme (id "${session.editingId}"). This is a builtin: saving stores a user override for the same id/status; use theme_reset to restore the shipped builtin.`
    }
    return `Editing theme "${session.name}" in place — changes update the same theme (id "${session.editingId}").`
  }
  const basedOn = session.basedOn
  const builtin = basedOn ? BUILTIN_THEMES.find((t) => t.id === basedOn) : undefined
  if (builtin) {
    return `Started a new draft copied from builtin "${builtin.name}" (a separate copy; the builtin is unchanged).`
  }
  const baseName = basedOn ? getThemeById(basedOn)?.definition.name : undefined
  return baseName
    ? `Started a new draft copied from "${baseName}".`
    : 'Draft started and applied live.'
}

function buildGuide() {
  return {
    intro:
      'Design themes with styles and semantic seeds, not raw hex plumbing. One draft at a time; changes preview live. Create new themes with theme_create; edit existing themes (including builtins) with theme_edit; commit with theme_commit, discard with theme_cancel, switch with theme_apply, remove with theme_delete, restore a builtin with theme_reset.',
    styles: THEME_STYLE_PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      appearance: p.appearance,
    })),
    seeds: ['bg', 'text', 'accent', 'green', 'red', 'amber'],
    colors: [...PALETTE_TOKENS],
    shapes: [...SHAPE_TOKENS],
    shapeLimits: SHAPE_LIMITS,
    fonts: {
      body: [...BUNDLED_BODY_FONT_IDS],
      mono: [...BUNDLED_MONO_FONT_IDS],
      bundled: [...BUNDLED_FONT_IDS],
      customRef: 'custom:fonts/<filename>.ttf|.otf',
      scale: { min: FONT_SCALE_MIN, max: FONT_SCALE_MAX, default: 1 },
    },
    wallpapers: {
      presets: [...WALLPAPER_PRESET_IDS],
      customRef: 'custom:images/<filename>.png|.jpg|.jpeg|.webp',
      shade: { min: WALLPAPER_SHADE_MIN, max: WALLPAPER_SHADE_MAX, default: WALLPAPER_DEFAULT_SHADE },
      opacity: { min: WALLPAPER_OPACITY_MIN, max: WALLPAPER_OPACITY_MAX, default: WALLPAPER_DEFAULT_OPACITY },
    },
    icons: {
      builtin: ['lucide', 'ionicons'],
      customRef: 'custom:icons/<folderName>',
    },
    nudge: {
      warmer: '-5..5', cooler: '-5..5', lighter: '-5..5', darker: '-5..5',
      softer: '-5..5', more_contrast: '-5..5', calmer: '-5..5', bigger_type: '-5..5',
    },
    workspace: {
      guest: {
        root: '/workspace/moch-theme',
        fonts: '/workspace/moch-theme/fonts/',
        images: '/workspace/moch-theme/images/',
        icons: '/workspace/moch-theme/icons/<packName>/',
      },
      note: 'Write custom assets from the agent workspace under /workspace/moch-theme/ and reference them as custom:fonts/<file>, custom:images/<file>, or custom:icons/<folder>.',
    },
    tools: [...THEME_TOOL_NAMES],
    workflow:
      '1) theme_get_state. 2) For a new theme use theme_create (optionally style=cozy|premium|minimal|playful|oled|focus|editorial|neon, base, name, appearance); for an existing theme use theme_edit(id). 3) Patch with semantic seeds/colors, shapes, fonts, wallpaper, icons, appearance, style, or nudge (warmer/lighter/softer/more_contrast/bigger_type, -5..5). 4) Use theme_suggest for ideas, theme_critique/theme_preview to check the result before committing. 5) Commit only when the user asks: theme_commit(as=active|draft|published), theme_cancel to discard, theme_apply to switch, theme_delete to remove, theme_reset for builtins. Builtins can be edited in place; their edits are stored as user overrides. One draft at a time; pass base_rev from the latest response.',
  }
}

function cloneWallpaperState(w: ThemeWallpaper): ThemeWallpaper {
  return { ...w }
}

function buildState(includeGuide = true) {
  const active = activeResolved()
  const open = draftSessionAtom.get()
  let draftResolved: ResolvedTheme | null = null
  let draft = null
  if (open) {
    draftResolved = resolveDraftSession(open)
    draft = {
      id: open.id,
      name: open.name,
      revision: open.revision,
      historyDepth: open.history.length,
      canUndo: open.cursor > 0,
      canRedo: open.cursor < open.history.length - 1,
      appearance: open.appearance,
      colors: { ...draftResolved.colors },
      shapes: { ...draftResolved.shapes },
      fonts: { ...draftResolved.fonts },
      wallpaper: cloneWallpaperState(draftResolved.wallpaper),
      icons: { ...draftResolved.icons },
      basedOn: open.basedOn,
      editing: editingInfo(open),
      metadata: {
        description: open.description,
        author: open.author,
        tags: open.tags,
      },
    }
  }
  const focus = draftResolved ?? active
  const contrast = contrastReport(focus)
  return {
    active: {
      id: active.definition.id,
      name: active.definition.name,
      appearance: active.definition.appearance,
      status: active.definition.status,
      builtin: Boolean(active.definition.builtin),
      overridden: isThemeOverridden(active.definition.id),
      fonts: { ...active.fonts },
      wallpaper: cloneWallpaperState(active.wallpaper),
      icons: { ...active.icons },
    },
    draft,
    extras: {
      fonts: { ...focus.fonts },
      wallpaper: cloneWallpaperState(focus.wallpaper),
      icons: { ...focus.icons },
    },
    assetWarnings: [...assetWarnings],
    contrast,
    themes: {
      published: listPublishedThemes().map(summarizeTheme),
      saved: listSavedThemes().map(summarizeTheme),
      drafts: listDraftThemes().map(summarizeTheme),
    },
    ...(includeGuide ? { guide: buildGuide() } : {}),
  }
}

function formatToolError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error)
  if (/^revision conflict/i.test(message)) {
    message = message.replace(/^revision conflict/i, 'Revision conflict')
  }
  return message
}

function validateTool(args: Record<string, unknown>) {
  const open = draftSessionAtom.get()
  const target = open ? 'draft' : 'active'
  const baseResolved = open ? resolveDraftSession(open) : activeResolved()
  const baseDef = baseResolved.definition
  const hasPatch =
    args.colors !== undefined ||
    args.shapes !== undefined ||
    args.appearance !== undefined ||
    args.fonts !== undefined ||
    args.wallpaper !== undefined ||
    args.icons !== undefined
  let resolved: ResolvedTheme
  if (hasPatch) {
    const validated = validateThemePatch({
      colors: args.colors as Record<string, unknown> | undefined,
      shapes: args.shapes as Record<string, unknown> | undefined,
      appearance: args.appearance,
      fonts: args.fonts as unknown,
      wallpaper: args.wallpaper as unknown,
      icons: args.icons as unknown,
    })
    const candidateColors = mergeColorPatch(baseDef.colors, validated.colors)
    const candidateShapes = { ...(baseDef.shapes ?? {}), ...validated.shapes }
    const candidate: ThemeDefinition = {
      ...baseDef,
      colors: candidateColors,
      shapes: candidateShapes,
      appearance: validated.appearance ?? baseDef.appearance,
      status: 'draft',
      ...(validated.fonts
        ? { fonts: { ...(baseDef.fonts ?? {}), ...validated.fonts } }
        : {}),
      ...(validated.wallpaper ? { wallpaper: validated.wallpaper } : {}),
      ...(validated.icons ? { icons: { ...(baseDef.icons ?? {}), ...validated.icons } } : {}),
    }
    resolved = resolveTheme(candidate)
  } else {
    resolved = baseResolved
  }
  const contrast: ContrastReport = contrastReport(resolved)
  return {
    target,
    valid: contrast.warnings.length === 0,
    failing: contrast.pairs.filter((pair) => !pair.aa),
    contrast,
    warnings: contrast.warnings,
    fonts: { ...resolved.fonts },
    wallpaper: cloneWallpaperState(resolved.wallpaper),
    icons: { ...resolved.icons },
  }
}

const ARG_ALLOWLIST: Record<string, readonly string[]> = {
  theme_get_state: ['include'],
  theme_create: ['name', 'base', 'description', 'author', 'appearance', 'if_open', 'style'],
  theme_edit: ['id', 'theme_id', 'as_copy', 'as_new', 'if_open'],
  theme_begin: ['name', 'base', 'description', 'author', 'appearance', 'as_new', 'if_open'],
  theme_patch: [
    'base_rev', 'colors', 'shapes', 'fonts', 'wallpaper', 'icons',
    'appearance', 'name', 'description', 'author', 'tags', 'style', 'nudge',
  ],
  theme_suggest: ['prompt', 'appearance', 'count'],
  theme_critique: [],
  theme_preview: [],
  theme_undo: [],
  theme_redo: [],
  theme_validate: ['colors', 'shapes', 'fonts', 'wallpaper', 'icons', 'appearance'],
  theme_commit: ['as', 'name', 'description', 'author', 'tags', 'activate'],
  theme_save: ['name', 'description', 'author', 'tags', 'activate'],
  theme_save_draft: ['name'],
  theme_publish: ['name', 'description', 'author', 'tags'],
  theme_cancel: [],
  theme_apply: ['id', 'theme_id', 'if_open'],
  theme_duplicate: ['id', 'theme_id', 'name'],
  theme_delete: ['id', 'theme_id'],
  theme_resume: ['id', 'theme_id', 'as_copy', 'as_new', 'if_open'],
  theme_list: [],
  theme_reset: ['id', 'theme_id'],
}

function assertOnlyArgs(tool: string, args: Record<string, unknown>) {
  const allowed = ARG_ALLOWLIST[tool]
  if (!allowed) return
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key))
  if (unknown.length) {
    throw new Error(
      `Unknown argument(s) for ${tool}: ${unknown.join(', ')}. Allowed: ${allowed.join(', ') || '(none)'}.`,
    )
  }
}

function mergeWarnings(...lists: Array<string[] | undefined>): string[] {
  const out: string[] = []
  for (const list of lists) {
    for (const warning of list ?? []) {
      if (warning && !out.includes(warning)) out.push(warning)
    }
  }
  return out
}

function presetPatch(style: string): {
  appearance: ThemeAppearance
  colors: Record<string, string>
  shapes: Record<string, unknown>
  fonts: Record<string, unknown>
  wallpaper?: ThemeWallpaper
  icons: Record<string, string>
} {
  const preset = getStylePreset(style)
  if (!preset) {
    throw new Error(
      `Unknown style "${style}". Available styles: ${THEME_STYLE_PRESETS.map((p) => p.id).join(', ')}.`,
    )
  }
  return {
    appearance: preset.appearance,
    colors: { ...(preset.colors as Record<string, string>) },
    shapes: { ...(preset.shapes ?? {}) },
    fonts: { ...(preset.fonts ?? {}) },
    wallpaper: preset.wallpaper,
    icons: { ...(preset.icons ?? {}) },
  }
}

function presetSwatches(preset: (typeof THEME_STYLE_PRESETS)[number]) {
  const resolved = resolveTheme({
    schemaVersion: 1,
    id: `style-${preset.id}`,
    name: preset.name,
    appearance: preset.appearance,
    status: 'draft',
    basedOn: preset.appearance === 'light' ? 'daylight' : 'mocheme',
    colors: preset.colors,
    shapes: preset.shapes,
    fonts: preset.fonts,
    wallpaper: preset.wallpaper,
    icons: preset.icons,
  })
  return {
    bg: resolved.colors.bg,
    text: resolved.colors.text,
    accent: resolved.colors.accent,
    green: resolved.colors.green,
    red: resolved.colors.red,
    amber: resolved.colors.amber,
  }
}

function suggestStyles(prompt: string, appearance: string | undefined, countRaw: unknown) {
  const count = Math.max(1, Math.min(5, typeof countRaw === 'number' ? Math.round(countRaw) : 3))
  const wanted = prompt.trim().toLowerCase()
  const scored = THEME_STYLE_PRESETS.filter((p) => !appearance || p.appearance === appearance).map((p) => {
    const hay = `${p.name} ${p.description} ${(p.tags ?? []).join(' ')}`.toLowerCase()
    const words = wanted.split(/[^a-z0-9]+/).filter((w) => w.length > 2)
    const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0)
    return { preset: p, score }
  }).sort((a, b) => b.score - a.score || a.preset.name.localeCompare(b.preset.name))
  return scored.slice(0, count).map(({ preset, score }) => ({
    id: preset.id,
    name: preset.name,
    description: preset.description,
    appearance: preset.appearance,
    why: score > 0 ? `Matches "${prompt}"` : 'A curated starting point',
    swatches: presetSwatches(preset),
  }))
}

function critiqueTheme() {
  const open = draftSessionAtom.get()
  const focus = open ? resolveDraftSession(open) : activeResolved()
  const contrast = contrastReport(focus)
  const failing = contrast.pairs.filter((pair) => !pair.aa)
  const issues: Array<{ severity: string; code: string; message: string; pair?: string; ratio?: number | null; fix?: { token: string; suggested: string } }> = failing.map((pair) => ({
    severity: pair.ratio !== null && pair.ratio < 2 ? 'error' : 'warn',
    code: 'contrast',
    message: `${pair.label} is ${pair.ratio === null ? 'not measurable' : `${pair.ratio.toFixed(2)}:1`}.`,
    pair: pair.label,
    ratio: pair.ratio,
    fix: pair.label.startsWith('accent')
      ? { token: 'accent', suggested: 'Choose a lighter/darker accent that clears 3:1 against its surface.' }
      : { token: pair.label.split('/')[0], suggested: 'Move this ink further from its surface in lightness.' },
  }))
  if (!focus.wallpaper || focus.wallpaper.kind === 'none') {
    issues.push({ severity: 'info', code: 'wallpaper', message: 'No wallpaper is set; surfaces are flat color.' })
  }
  const score = Math.max(0, 100 - failing.filter((p) => p.ratio !== null && p.ratio < 2).length * 20 - failing.length * 6)
  return {
    score,
    issues,
    contrast,
    warnings: contrast.warnings,
    summary: failing.length
      ? `${failing.length} contrast issue(s) to fix before committing.`
      : 'Palette passes the current contrast checks. Preview it, then commit or keep iterating.',
  }
}

function previewTheme() {
  const open = draftSessionAtom.get()
  const focus = open ? resolveDraftSession(open) : activeResolved()
  const c = focus.colors
  return {
    name: focus.definition.name,
    appearance: focus.definition.appearance,
    swatches: { bg: c.bg, bgCard: c.bgCard, text: c.text, accent: c.accent, userBubble: c.userBubble },
    mock: {
      assistantBubble: c.assistantBubble,
      userBubble: c.userBubble,
      userText: c.userText,
      card: c.bgCard,
      composer: c.bgElev,
      accent: c.accent,
    },
    fonts: { ...focus.fonts },
    wallpaper: cloneWallpaperState(focus.wallpaper),
    icons: { ...focus.icons },
    contrast: contrastReport(focus),
  }
}

async function dispatchTool(tool: string, args: Record<string, unknown>): Promise<unknown> {
  assertOnlyArgs(tool, args)
  switch (tool) {
    case 'theme_get_state':
      return { state: buildState(true) }

    case 'theme_suggest': {
      const prompt = optString(args, 'prompt') ?? ''
      const appearance = optString(args, 'appearance')
      if (appearance && appearance !== 'dark' && appearance !== 'light') {
        throw new Error('Invalid appearance: expected "dark" or "light".')
      }
      return { suggestions: suggestStyles(prompt, appearance, args.count) }
    }

    case 'theme_critique':
      return critiqueTheme()

    case 'theme_preview':
      return previewTheme()

    case 'theme_create':
    case 'theme_begin': {
      // Validate the legacy flag even though create is always a new theme.
      void optBoolean(args, 'as_new')
      const hadDraft = draftSessionAtom.get() !== null
      const style = optString(args, 'style')
      const stylePatch = style ? presetPatch(style) : null
      const session = createDraft({
        name: optString(args, 'name'),
        base: optString(args, 'base'),
        description: optString(args, 'description'),
        author: optString(args, 'author'),
        appearance: (args.appearance as ThemeAppearance | undefined) ?? stylePatch?.appearance,
        if_open: args.if_open as 'stash' | 'error' | 'discard' | undefined,
      })
      let current = session
      if (stylePatch) {
        current = patchDraft({
          colors: stylePatch.colors as Partial<Palette>,
          shapes: stylePatch.shapes as Partial<Shape>,
          fonts: stylePatch.fonts as Partial<ThemeFonts>,
          wallpaper: stylePatch.wallpaper,
          icons: stylePatch.icons as Partial<ThemeIcons>,
        }).session
      }
      await flushThemeExtras()
      return {
        resumed: false,
        stashed: hadDraft,
        id: current.id,
        message: hadDraft
          ? `Started a new draft; the previously open draft was stashed as a copy. ${describeSessionStart(current, false)}`
          : describeSessionStart(current, false),
        editing: editingInfo(current),
        state: buildState(false),
      }
    }

    case 'theme_edit':
    case 'theme_resume': {
      const id = optString(args, 'id') ?? optString(args, 'theme_id')
      if (!id) {
        throw new Error('theme_edit requires an "id" (see theme_list for available theme ids).')
      }
      const hadDraft = draftSessionAtom.get() !== null
      const session = editDraft({
        id,
        as_copy: optBoolean(args, 'as_copy') ?? optBoolean(args, 'as_new'),
        if_open: args.if_open as 'stash' | 'error' | 'discard' | undefined,
      })
      await flushThemeExtras()
      return {
        resumed: hadDraft,
        id: session.id,
        message: describeSessionStart(session, hadDraft),
        editing: editingInfo(session),
        state: buildState(false),
      }
    }

    case 'theme_patch': {
      const current = draftSessionAtom.get()
      const beforeResolved = current ? resolveDraftSession(current) : null
      const style = optString(args, 'style')
      const stylePatch = style ? presetPatch(style) : null
      const result = patchDraft({
        base_rev: args.base_rev as number | undefined,
        colors: { ...(stylePatch?.colors ?? {}), ...((args.colors as Partial<Palette>) ?? {}) },
        shapes: { ...(stylePatch?.shapes ?? {}), ...((args.shapes as Partial<Shape>) ?? {}) },
        fonts: { ...(stylePatch?.fonts ?? {}), ...((args.fonts as Partial<ThemeFonts>) ?? {}) },
        wallpaper: (args.wallpaper as ThemeWallpaper | undefined) ?? stylePatch?.wallpaper,
        icons: { ...(stylePatch?.icons ?? {}), ...((args.icons as Partial<ThemeIcons>) ?? {}) },
        appearance: (args.appearance as ThemeAppearance | undefined) ?? stylePatch?.appearance,
        name: args.name as string | undefined,
        description: args.description as string | undefined,
        author: args.author as string | undefined,
        tags: args.tags as string[] | undefined,
        nudge: args.nudge as ThemeNudge | undefined,
      })
      await flushThemeExtras()
      const afterResolved = resolveDraftSession(result.session)
      const changed = beforeResolved
        ? diffResolvedThemes(beforeResolved, afterResolved)
        : { colors: {}, shapes: {}, fonts: {}, icons: {} }
      return {
        revision: result.session.revision,
        changed,
        warnings: mergeWarnings(result.warnings, assetWarnings),
        contrast: result.contrast,
        auto_adjusted: result.autoAdjusted,
        editing: editingInfo(result.session),
        draft: buildState(false).draft,
      }
    }

    case 'theme_undo': {
      if (draftSessionAtom.get()) {
        const session = undoDraft()
        const contrast = contrastReport(resolveDraftSession(session))
        await flushThemeExtras()
        return { revision: session.revision, draft: buildState(false).draft, contrast, warnings: mergeWarnings(contrast.warnings, assetWarnings) }
      }
      const undone = await undoLastThemeCommit()
      await flushThemeExtras()
      return { restored: undone.restored, active: undone.active, state: buildState(false) }
    }

    case 'theme_redo': {
      if (draftSessionAtom.get()) {
        const session = redoDraft()
        const contrast = contrastReport(resolveDraftSession(session))
        await flushThemeExtras()
        return { revision: session.revision, draft: buildState(false).draft, contrast, warnings: mergeWarnings(contrast.warnings, assetWarnings) }
      }
      const redone = await redoLastThemeCommit()
      await flushThemeExtras()
      return { restored: redone.restored, active: redone.active, state: buildState(false) }
    }

    case 'theme_validate':
      return validateTool(args)

    case 'theme_commit': {
      const as = optString(args, 'as') ?? 'active'
      if (as !== 'active' && as !== 'saved' && as !== 'draft' && as !== 'published') {
        throw new Error('Invalid commit "as": expected active, saved, draft, or published.')
      }
      const saved = await commitDraft({
        as: as === 'saved' ? 'active' : (as as 'active' | 'draft' | 'published'),
        name: optString(args, 'name'),
        description: optString(args, 'description'),
        author: optString(args, 'author'),
        tags: args.tags as string[] | undefined,
        activate: optBoolean(args, 'activate'),
      })
      await flushThemeExtras()
      return { id: saved.id, theme: saved.theme, updated: saved.updated, state: buildState(false) }
    }

    case 'theme_save': {
      const saved = await saveDraft({
        name: optString(args, 'name'),
        description: optString(args, 'description'),
        author: optString(args, 'author'),
        tags: args.tags as string[] | undefined,
        activate: optBoolean(args, 'activate'),
      })
      await flushThemeExtras()
      return { id: saved.id, theme: saved.theme, updated: saved.updated, state: buildState(false) }
    }

    case 'theme_save_draft': {
      const saved = await saveDraftAsDraft({ name: optString(args, 'name') })
      await flushThemeExtras()
      return { id: saved.id, theme: saved.theme, updated: saved.updated, state: buildState(false) }
    }

    case 'theme_publish': {
      const published = await publishDraft({
        name: optString(args, 'name'),
        description: optString(args, 'description'),
        author: optString(args, 'author'),
        tags: args.tags as string[] | undefined,
      })
      await flushThemeExtras()
      return {
        id: published.id,
        theme: published.theme,
        exported: published.exported,
        updated: published.updated,
        state: buildState(false),
      }
    }

    case 'theme_cancel': {
      const cancelled = await cancelDraft()
      await flushThemeExtras()
      return { ...cancelled, state: buildState(false) }
    }

    case 'theme_apply': {
      const id = optString(args, 'id') ?? optString(args, 'theme_id')
      if (!id) throw new Error('theme_apply requires an "id" (see theme_list).')
      const applied = await applyThemeById(id, {
        if_open: args.if_open as 'stash' | 'error' | 'discard' | undefined,
      })
      await flushThemeExtras()
      return { ...applied, state: buildState(false) }
    }

    case 'theme_duplicate': {
      const id = optString(args, 'id') ?? optString(args, 'theme_id')
      if (!id) throw new Error('theme_duplicate requires an "id" (see theme_list).')
      const theme = duplicateTheme(id, optString(args, 'name'))
      await flushThemeExtras()
      return { id: theme.id, theme, state: buildState(false) }
    }

    case 'theme_delete': {
      const id = optString(args, 'id') ?? optString(args, 'theme_id')
      if (!id) throw new Error('theme_delete requires an "id" (see theme_list).')
      const result = deleteTheme(id)
      await flushThemeExtras()
      return { ...result, state: buildState(false) }
    }

    case 'theme_list':
      return {
        published: listPublishedThemes().map(summarizeTheme),
        saved: listSavedThemes().map(summarizeTheme),
        drafts: listDraftThemes().map(summarizeTheme),
      }

    case 'theme_reset': {
      const id = optString(args, 'id') ?? optString(args, 'theme_id')
      if (!id) {
        throw new Error('theme_reset requires an "id" (a builtin theme id; see theme_list).')
      }
      const result = resetTheme(id)
      await flushThemeExtras()
      return {
        id: result.id,
        restored: result.restored,
        hadOverride: result.hadOverride,
        draftClosed: result.draftClosed,
        message: result.hadOverride
          ? `Restored builtin theme "${result.restored.name}" (id "${result.id}") and removed the user override.`
          : `Theme "${result.restored.name}" is already the shipped builtin.`,
        state: buildState(false),
      }
    }

    default:
      throw new Error(
        `Unknown theme tool "${tool}". Available tools: ${THEME_TOOL_NAMES.join(', ')}`,
      )
  }
}

/** Pure handler for one RPC payload string (testable without RN). */
export async function handleThemeRpcPayload(payload: string): Promise<ThemeRpcEnvelope> {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    return {
      text: `Invalid theme request JSON: ${error instanceof Error ? error.message : String(error)}`,
      is_error: true,
    }
  }
  try {
    if (!isPlainObject(parsed)) {
      throw new Error('Invalid theme request: expected {"tool": string, "args": object}.')
    }
    const tool = parsed.tool
    if (typeof tool !== 'string' || !tool) {
      throw new Error('Invalid theme request: "tool" must be a non-empty string.')
    }
    const args = asArgs(parsed.args)
    const result = await dispatchTool(tool, args)
    return { text: JSON.stringify(result), is_error: false }
  } catch (error) {
    return { text: formatToolError(error), is_error: true }
  }
}
