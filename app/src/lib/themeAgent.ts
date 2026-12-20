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
  type Palette,
  type Shape,
  type ThemeDefinition,
  type ThemeDraftSession,
  type ResolvedTheme,
  type ContrastReport,
} from './theme'
import {
  beginDraft,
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
  'theme_begin',
  'theme_patch',
  'theme_undo',
  'theme_redo',
  'theme_validate',
  'theme_save',
  'theme_save_draft',
  'theme_publish',
  'theme_cancel',
  'theme_resume',
  'theme_list',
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
    const envelope = handleThemeRpcPayload(payload)
    const responseJson = JSON.stringify({ text: envelope.text, is_error: envelope.is_error })
    try {
      const bridge = resolveNativeBridge()
      if (bridge) bridge.reply(id, responseJson)
    } catch {
      // No bridge / context destroyed: drop the reply safely.
    }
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
  }
}

function activeResolved(): ResolvedTheme {
  const activeId = themeId.get() || 'mocheme'
  return getThemeById(activeId) ?? getThemeById('mocheme') ?? resolveTheme(BUILTIN_THEMES[0])
}

const PALETTE_TOKENS = Object.keys(C)
const SHAPE_TOKENS = Object.keys(S)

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
} | null {
  if (!open || !open.editingId) return null
  const target = getThemeById(open.editingId)
  return {
    id: open.editingId,
    name: target?.definition.name ?? open.name,
    status: open.editingStatus ?? target?.definition.status ?? 'draft',
    in_place: true,
  }
}

function describeSessionStart(session: ThemeDraftSession, hadDraft: boolean): string {
  if (hadDraft) {
    return 'A theme draft was already open, so it was resumed instead of starting a second one.'
  }
  if (session.editingId) {
    return `Editing theme "${session.name}" in place — changes update the same theme (id "${session.editingId}").`
  }
  const basedOn = session.basedOn
  const builtin = basedOn ? BUILTIN_THEMES.find((t) => t.id === basedOn) : undefined
  if (builtin) {
    return `Started a new draft copied from builtin "${builtin.name}" (builtins cannot be edited in place).`
  }
  const baseName = basedOn ? getThemeById(basedOn)?.definition.name : undefined
  return baseName
    ? `Started a new draft copied from "${baseName}".`
    : 'Draft started and applied live.'
}

function buildGuide() {
  return {
    intro:
      "Customize Moch's live UI through theme tools. Call theme_get_state first to read the active theme, the color/shape token vocabulary, the contrast report, and the workflow. Changes preview live on the user's device; only one draft can be open at a time. To modify an existing saved/published theme, call theme_begin with base=<id> (or theme_resume(id) / no base for the active user theme); it edits that theme IN PLACE — same id, name, status. theme_save/theme_publish update the same id; they do not create a new theme. Only pass as_new=true when the user explicitly asks for a new/copy/remix; builtins are copied automatically.",
    colors: [...PALETTE_TOKENS],
    shapes: [...SHAPE_TOKENS],
    shapeLimits: SHAPE_LIMITS,
    workflow:
      '1) Call theme_get_state first. 2) To modify an existing saved/published theme — especially when the user names a theme (e.g. "edit my Ocean theme accent") — call theme_begin with base=<id> (or theme_resume(id), or no base when the active theme is that user theme); it edits that theme IN PLACE — same id, name, status. Only pass as_new=true when the user explicitly asks for a new/copy/remix; builtins are copied automatically (builtins cannot be edited in place). 3) For a genuinely new theme, call theme_begin (optionally base/name); it applies live. 4) Iterate freely with theme_patch (colors, shapes, appearance) — pass base_rev from the latest response to avoid conflicts; use theme_undo/theme_redo to step through history. 5) Check contrast warnings and fix any low-contrast pairs (verify with theme_validate if needed). 6) Only call theme_save, theme_save_draft, theme_publish, or theme_cancel when the user asks or confirms; for an in-place edit, theme_save/theme_publish update the same id — they do not create a new theme. 7) Explain changes to the user in plain words. One draft at a time.',
  }
}

function buildState() {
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
    },
    draft,
    contrast,
    themes: {
      published: listPublishedThemes().map(summarizeTheme),
      saved: listSavedThemes().map(summarizeTheme),
      drafts: listDraftThemes().map(summarizeTheme),
    },
    guide: buildGuide(),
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
    args.colors !== undefined || args.shapes !== undefined || args.appearance !== undefined
  let resolved: ResolvedTheme
  if (hasPatch) {
    const validated = validateThemePatch({
      colors: args.colors as Record<string, unknown> | undefined,
      shapes: args.shapes as Record<string, unknown> | undefined,
      appearance: args.appearance,
    })
    const candidateColors = mergeColorPatch(baseDef.colors, validated.colors)
    const candidateShapes = { ...(baseDef.shapes ?? {}), ...validated.shapes }
    const candidate: ThemeDefinition = {
      ...baseDef,
      colors: candidateColors,
      shapes: candidateShapes,
      appearance: validated.appearance ?? baseDef.appearance,
      status: 'draft',
    }
    resolved = resolveTheme(candidate)
  } else {
    resolved = baseResolved
  }
  const contrast: ContrastReport = contrastReport(resolved)
  return {
    target,
    valid: true,
    contrast,
    warnings: contrast.warnings,
  }
}

function dispatchTool(tool: string, args: Record<string, unknown>): unknown {
  switch (tool) {
    case 'theme_get_state':
      return { state: buildState() }

    case 'theme_begin': {
      const hadDraft = draftSessionAtom.get() !== null
      const session = beginDraft({
        base: optString(args, 'base'),
        name: optString(args, 'name'),
        description: optString(args, 'description'),
        author: optString(args, 'author'),
        appearance: args.appearance as 'dark' | 'light' | undefined,
        as_new: optBoolean(args, 'as_new'),
      })
      return {
        resumed: hadDraft,
        message: describeSessionStart(session, hadDraft),
        editing: editingInfo(session),
        state: buildState(),
      }
    }

    case 'theme_patch': {
      const current = draftSessionAtom.get()
      const beforeResolved = current ? resolveDraftSession(current) : null
      const result = patchDraft({
        base_rev: args.base_rev as number | undefined,
        colors: args.colors as Partial<Palette> | undefined,
        shapes: args.shapes as Partial<Shape> | undefined,
        appearance: args.appearance as 'dark' | 'light' | undefined,
        name: args.name as string | undefined,
        description: args.description as string | undefined,
        author: args.author as string | undefined,
        tags: args.tags as string[] | undefined,
      })
      const afterResolved = resolveDraftSession(result.session)
      const changed = beforeResolved
        ? diffResolvedThemes(beforeResolved, afterResolved)
        : { colors: {}, shapes: {} }
      return {
        state: buildState(),
        editing: editingInfo(result.session),
        changed,
        warnings: result.warnings,
        contrast: result.contrast,
        revision: result.session.revision,
      }
    }

    case 'theme_undo': {
      const session = undoDraft()
      const contrast = contrastReport(resolveDraftSession(session))
      return { state: buildState(), contrast, warnings: contrast.warnings, revision: session.revision }
    }

    case 'theme_redo': {
      const session = redoDraft()
      const contrast = contrastReport(resolveDraftSession(session))
      return { state: buildState(), contrast, warnings: contrast.warnings, revision: session.revision }
    }

    case 'theme_validate':
      return validateTool(args)

    case 'theme_save': {
      const saved = saveDraft({
        name: optString(args, 'name'),
        description: optString(args, 'description'),
        author: optString(args, 'author'),
        tags: args.tags as string[] | undefined,
      })
      return { id: saved.id, theme: saved.theme, updated: saved.updated, state: buildState() }
    }

    case 'theme_save_draft': {
      const saved = saveDraftAsDraft({ name: optString(args, 'name') })
      return { id: saved.id, theme: saved.theme, updated: saved.updated, state: buildState() }
    }

    case 'theme_publish': {
      const published = publishDraft({
        name: optString(args, 'name'),
        description: optString(args, 'description'),
        author: optString(args, 'author'),
        tags: args.tags as string[] | undefined,
      })
      return {
        id: published.id,
        theme: published.theme,
        exported: published.exported,
        updated: published.updated,
        state: buildState(),
      }
    }

    case 'theme_cancel': {
      const cancelled = cancelDraft()
      return { ...cancelled, state: buildState() }
    }

    case 'theme_resume': {
      const id = optString(args, 'id') ?? optString(args, 'theme_id')
      if (!id) {
        throw new Error('theme_resume requires an "id" (see theme_list for available theme ids).')
      }
      const hadDraft = draftSessionAtom.get() !== null
      const session = resumeTheme(id, { as_new: optBoolean(args, 'as_new') })
      return {
        resumed: hadDraft,
        id: session.id,
        message: describeSessionStart(session, hadDraft),
        editing: editingInfo(session),
        state: buildState(),
      }
    }

    case 'theme_list':
      return {
        published: listPublishedThemes().map(summarizeTheme),
        saved: listSavedThemes().map(summarizeTheme),
        drafts: listDraftThemes().map(summarizeTheme),
      }

    default:
      throw new Error(
        `Unknown theme tool "${tool}". Available tools: ${THEME_TOOL_NAMES.join(', ')}`,
      )
  }
}

/** Pure handler for one RPC payload string (testable without RN). */
export function handleThemeRpcPayload(payload: string): ThemeRpcEnvelope {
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
    const result = dispatchTool(tool, args)
    return { text: JSON.stringify(result), is_error: false }
  } catch (error) {
    return { text: formatToolError(error), is_error: true }
  }
}
