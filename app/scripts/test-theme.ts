// Unit tests for the dynamic theme engine (src/lib/theme.ts), draft session
// lifecycle (src/lib/themeDraft.ts), and the moch-theme MCP RPC handler
// (src/lib/themeAgent.ts). No RN, no device: storage is injected in-memory and
// the native module/emitter are fakes.
export {}

type ThemeMod = typeof import('../src/lib/theme')
type DraftMod = typeof import('../src/lib/themeDraft')
type AgentMod = typeof import('../src/lib/themeAgent')
type ThemeDefinition = import('../src/lib/theme').ThemeDefinition
type ThemeDraftSession = import('../src/lib/theme').ThemeDraftSession

let th: ThemeMod
let dr: DraftMod
let ag: AgentMod

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function makeStorage() {
  const map = new Map<string, string>()
  return {
    map,
    adapter: {
      async getItem(key: string) {
        return map.get(key) ?? null
      },
      async setItem(key: string, value: string) {
        map.set(key, value)
      },
      async removeItem(key: string) {
        map.delete(key)
      },
    },
  }
}

async function reset() {
  await th.flushThemePersistence()
  const store = makeStorage()
  th._useThemeStorageForTests(store.adapter)
  th.draftSessionAtom.set(null)
  th.userThemesAtom.set([])
  th.themeId.set('mocheme')
  const mocheme = th.BUILTIN_THEMES.find((t) => t.id === 'mocheme')!
  th.applyResolvedTheme(th.resolveTheme(mocheme))
  await th.flushThemePersistence()
  return store
}

function rpc(tool: string, args: Record<string, unknown> = {}) {
  return ag.handleThemeRpcPayload(JSON.stringify({ tool, args }))
}

function parseOk(res: { text: string; is_error: boolean }, label: string): any {
  check(`${label} succeeds`, res.is_error === false, res.text.slice(0, 180))
  try {
    return JSON.parse(res.text)
  } catch (e) {
    check(`${label} returns JSON text`, false, `${String(e)}: ${res.text.slice(0, 120)}`)
    return {}
  }
}

function expectThrow(fn: () => unknown, matcher: RegExp): string {
  try {
    fn()
    return ''
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    check(`throws matching ${matcher}`, matcher.test(msg), msg)
    return msg
  }
}

type FakeReply = { id: string; responseJson: string }

function makeFakeBridge() {
  const replies: FakeReply[] = []
  return {
    replies,
    module: {
      reply(id: string, responseJson: string) {
        replies.push({ id, responseJson })
      },
    },
  }
}

function makeFakeEmitter() {
  const listeners: Record<string, Array<(e: unknown) => void>> = {}
  return {
    emit(name: string, ev: unknown) {
      for (const cb of (listeners[name] ?? []).slice()) cb(ev)
    },
    listenerCount(name = 'mochThemeRpc') {
      return (listeners[name] ?? []).length
    },
    emitter: {
      addListener(name: string, cb: (e: any) => void) {
        ;(listeners[name] ??= []).push(cb)
        return {
          remove: () => {
            const list = listeners[name] ?? []
            const i = list.indexOf(cb)
            if (i >= 0) list.splice(i, 1)
          },
        }
      },
    },
  }
}

async function main() {
  th = await import('../src/lib/theme')
  dr = await import('../src/lib/themeDraft')
  ag = await import('../src/lib/themeAgent')

  // ── Builtins + resolution ────────────────────────────────────────────────
  const builtinIds = th.BUILTIN_THEMES.map((t) => t.id)
  check('builtin gallery has mocheme/relay/daylight + 5+ extras', builtinIds.includes('mocheme') && builtinIds.includes('relay') && builtinIds.includes('daylight') && th.BUILTIN_THEMES.length >= 8, builtinIds.join(', '))
  check(
    'all builtins are published, builtin-flagged, described, with appearance',
    th.BUILTIN_THEMES.every((t) => t.status === 'published' && t.builtin === true && !!t.description && !!t.author && (t.appearance === 'dark' || t.appearance === 'light')),
  )
  check(
    'light theme and true-black OLED theme exist',
    th.BUILTIN_THEMES.some((t) => t.appearance === 'light') && th.resolveTheme(th.BUILTIN_THEMES.find((t) => t.id === 'oled')!).colors.bg === '#000000',
  )
  check('ThemeId is an open string id', th.themeId.get() === 'mocheme')

  const mochemeDef = th.BUILTIN_THEMES.find((t) => t.id === 'mocheme')!
  const relayDef = th.BUILTIN_THEMES.find((t) => t.id === 'relay')!
  const mr = th.resolveTheme(mochemeDef)
  const rr = th.resolveTheme(relayDef)
  check(
    'mocheme resolves to exact existing palette',
    mr.colors.bg === '#0C0A18' &&
      mr.colors.bgCard === '#181528' &&
      mr.colors.accent === '#F79236' &&
      mr.colors.onAccent === '#2E1A08' &&
      mr.colors.accentLine === 'rgba(247,146,54,.5)' &&
      mr.colors.scrim === 'rgba(0,0,0,0.55)' &&
      mr.colors.userBubble === '#211D33' &&
      mr.colors.btnTint === 'rgba(248,239,229,0.06)',
  )
  check(
    'mocheme resolves to exact existing shapes',
    mr.shapes.tileSize === 28 &&
      mr.shapes.tileRadius === 5 &&
      mr.shapes.rowMinHeight === 42 &&
      mr.shapes.composerBorder === 1.5 &&
      mr.shapes.assistantAvatar === true &&
      mr.shapes.modelChipTint === true &&
      mr.shapes.askPlaceholder === 'Ask Mochi or enter a command…',
  )
  check(
    'relay resolves to exact existing palette/shapes',
    rr.colors.bg === '#050C0F' &&
      rr.colors.accent === '#39CADB' &&
      rr.colors.onAccent === '#052529' &&
      rr.colors.thinkBorder === 'transparent' &&
      rr.colors.btnTint === 'transparent' &&
      rr.shapes.composerBorder === 1,
  )
  check('Palette has 36 tokens and Shape has 19', Object.keys(mr.colors).length === 36 && Object.keys(mr.shapes).length === 19)
  check(
    'THEME_OPTIONS keeps mocheme/relay with derived swatches',
    th.THEME_OPTIONS.length === 2 &&
      th.THEME_OPTIONS[0].id === 'mocheme' &&
      th.THEME_OPTIONS[0].swatches[1] === mr.colors.accent &&
      th.THEME_OPTIONS[1].swatches[0] === rr.colors.bg,
  )

  // Partial custom theme: derive accent/soft/border/status tokens.
  const partial: ThemeDefinition = {
    schemaVersion: 1,
    id: 'my-partial',
    name: 'My Partial',
    appearance: 'dark',
    status: 'draft',
    colors: {
      bg: '#101010',
      text: '#F0F0F0',
      accent: '#FACC15',
      red: '#FF4444',
      amber: '#FFB020',
      green: '#22C55E',
    },
  }
  const pr = th.resolveTheme(partial)
  check(
    'partial dark theme derives surfaces from bg',
    pr.colors.bgCard !== mr.colors.bgCard && th.isValidColor(pr.colors.bgCard) && pr.colors.bgRaised === pr.colors.bgElev,
  )
  check(
    'partial theme derives accent companions + dark ink for bright accent',
    pr.colors.accentSoft === 'rgba(250,204,21,0.12)' &&
      pr.colors.accentLine === 'rgba(250,204,21,0.5)' &&
      pr.colors.onAccent === '#2E1A08' &&
      pr.colors.accentDark !== pr.colors.accent &&
      th.isValidColor(pr.colors.accentText),
  )
  check(
    'partial theme derives status soft tints + borders from text',
    pr.colors.redSoft === 'rgba(255,68,68,0.12)' &&
      pr.colors.amberSoft === 'rgba(255,176,32,0.12)' &&
      pr.colors.greenTint === 'rgba(34,197,94,0.12)' &&
      pr.colors.border.startsWith('rgba(240,240,240,') &&
      pr.colors.textDim !== '#F0F0F0',
  )

  const lightPartial = th.resolveTheme({
    schemaVersion: 1,
    id: 'my-light',
    name: 'My Light',
    appearance: 'light',
    status: 'draft',
    colors: { accent: '#0055FF' },
  })
  const daylight = th.resolveTheme(th.BUILTIN_THEMES.find((t) => t.id === 'daylight')!)
  check('light appearance uses daylight as its base', lightPartial.colors.bg === daylight.colors.bg)
  check(
    'light accent derives white onAccent for dark accent',
    lightPartial.colors.onAccent === '#FFFFFF' && lightPartial.colors.accentSoft === 'rgba(0,85,255,0.12)',
  )

  // Validation + clamping.
  expectThrow(() => th.validateThemePatch({ colors: { accent: 'blue' } }), /accent.*#RGB/)
  expectThrow(() => th.validateThemePatch({ colors: { accent: '#12' } }), /Invalid color/)
  expectThrow(() => th.validateThemePatch({ colors: { nope: '#fff' } }), /Unknown color token "nope"/)
  expectThrow(() => th.validateThemePatch({ shapes: { nope: 1 } }), /Unknown shape token "nope"/)
  expectThrow(() => th.validateThemePatch({ shapes: { tileSize: 'big' } }), /Invalid shape value for "tileSize"/)
  expectThrow(() => th.validateThemePatch({ shapes: { assistantCard: 'yes' } }), /Invalid shape value for "assistantCard"/)
  expectThrow(() => th.validateThemePatch({ appearance: 'none' }), /Invalid appearance/)
  expectThrow(
    () =>
      th.resolveTheme({
        schemaVersion: 1,
        id: 'bad',
        name: 'Bad',
        appearance: 'dark',
        status: 'draft',
        colors: { bg: 'not-a-color' },
      }),
    /Invalid color for "bg"/,
  )
  const clamped = th.validateThemePatch({
    shapes: {
      tileSize: 999,
      tileRadius: -4,
      rowMinHeight: 1,
      composerBorder: 9,
      sendSize: 1,
      askPlaceholder: 'x'.repeat(200),
    },
  })
  check(
    'shape values clamp to sane ranges + placeholder capped at 80',
    clamped.shapes.tileSize === 48 &&
      clamped.shapes.tileRadius === 0 &&
      clamped.shapes.rowMinHeight === 30 &&
      clamped.shapes.composerBorder === 4 &&
      clamped.shapes.sendSize === 18 &&
      clamped.shapes.askPlaceholder!.length === 80,
  )
  check('valid #RGB/#RRGGBB/#RRGGBBAA/rgb/rgba colors accepted', th.isValidColor('#abc') && th.isValidColor('#AABBCC') && th.isValidColor('#AABBCC80') && th.isValidColor('rgb(1, 2, 3)') && th.isValidColor('rgba(1,2,3,0.5)') && !th.isValidColor('#12345'))

  // ── Draft lifecycle ──────────────────────────────────────────────────────
  let store = await reset()
  const began = dr.beginDraft()
  check(
    'beginDraft copies active theme, revision 1, history 1, live applied',
    began.name === 'Mocheme Remix' &&
      began.basedOn === 'mocheme' &&
      began.previousActiveId === 'mocheme' &&
      began.revision === 1 &&
      began.history.length === 1 &&
      began.cursor === 0 &&
      th.C.accent === '#F79236' &&
      th.S.radiusCard === 12 &&
      th.themeId.get() === 'mocheme',
  )
  const again = dr.beginDraft({ base: 'relay', name: 'Ignored' })
  check('beginDraft resumes existing draft instead of creating a second', again.id === began.id && again.name === began.name)
  await th.flushThemePersistence()
  const backupRaw = store.map.get(th.themeStorageKeys.draftBackup)
  check('beginDraft persists draft backup', !!backupRaw && JSON.parse(backupRaw!).id === began.id)

  const patched = dr.patchDraft({ base_rev: 1, colors: { accent: '#22D3EE' }, shapes: { radiusCard: 20 } })
  check(
    'patchDraft applies live immediately + bumps revision/history',
    th.C.accent === '#22D3EE' &&
      th.S.radiusCard === 20 &&
      patched.session.revision === 2 &&
      patched.session.history.length === 2 &&
      patched.session.cursor === 1,
  )
  check(
    'patchDraft recomputes derived accent tokens + returns contrast warnings',
    patched.contrast.pairs.length === 8 &&
      th.C.accentSoft === 'rgba(34,211,238,0.12)' &&
      th.C.onAccent === '#2E1A08' &&
      th.C.accentText !== began.colors.accentText &&
      Array.isArray(patched.warnings),
  )

  const beforeConflictBg = th.C.bg
  const conflictMsg = expectThrow(
    () => dr.patchDraft({ base_rev: 1, colors: { bg: '#000000' } }),
    /revision conflict/,
  )
  check(
    'revision conflict names current revision and does not mutate',
    conflictMsg.includes('2') && th.C.bg === beforeConflictBg && dr.draftSessionAtom.get()?.revision === 2 && dr.draftSessionAtom.get()?.history.length === 2,
  )
  expectThrow(() => dr.patchDraft({ colors: { accent: 'nope' } }), /Invalid color for "accent"/)
  expectThrow(() => dr.patchDraft({ colors: { bogus: '#fff' } as any }), /Unknown color token "bogus"/)
  expectThrow(() => dr.patchDraft({ shapes: { tileSize: true as any } }), /Invalid shape value for "tileSize"/)
  check('invalid patch leaves live tokens and revision untouched', th.C.accent === '#22D3EE' && dr.draftSessionAtom.get()?.revision === 2)

  const undone = dr.undoDraft()
  check('undoDraft restores previous snapshot live + increments revision', undone.revision === 3 && undone.cursor === 0 && th.C.accent === '#F79236' && th.S.radiusCard === 12)
  const redone = dr.redoDraft()
  check('redoDraft reapplies snapshot live', redone.revision === 4 && redone.cursor === 1 && th.C.accent === '#22D3EE' && th.S.radiusCard === 20)
  dr.undoDraft()
  dr.patchDraft({ base_rev: 5, colors: { accent: '#FF00AA' } })
  check('patch after undo truncates redo tail', dr.draftSessionAtom.get()!.history.length === 2 && dr.draftSessionAtom.get()!.cursor === 1)

  await reset()
  dr.beginDraft()
  expectThrow(() => dr.undoDraft(), /Nothing to undo/)
  expectThrow(() => dr.redoDraft(), /Nothing to redo/)

  // History cap at 100 snapshots.
  store = await reset()
  dr.beginDraft()
  for (let i = 0; i < 105; i++) {
    const cur = dr.draftSessionAtom.get()!
    dr.patchDraft({ base_rev: cur.revision, shapes: { radiusChip: (i % 20) + 1 } })
  }
  const capped = dr.draftSessionAtom.get()!
  check('draft history caps at 100 snapshots', capped.history.length === 100 && capped.cursor === 99)

  // begin from explicit base.
  await reset()
  const fromBase = dr.beginDraft({ base: 'daylight' })
  check(
    'beginDraft(base) copies that theme and appearance',
    fromBase.basedOn === 'daylight' &&
      fromBase.appearance === 'light' &&
      th.themeAppearance.get() === 'light' &&
      th.C.bg === daylight.colors.bg &&
      fromBase.name === 'Daylight Remix',
  )

  // save_draft restores previous active.
  store = await reset()
  await th.setTheme('relay')
  await th.flushThemePersistence()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#FF8800' } })
  const savedDraft = dr.saveDraftAsDraft({ name: 'Saved Draft Theme' })
  await th.flushThemePersistence()
  check(
    'saveDraftAsDraft stores full resolved draft + restores previous active live',
    savedDraft.theme.status === 'draft' &&
      savedDraft.theme.name === 'Saved Draft Theme' &&
      Object.keys(savedDraft.theme.colors).length === 36 &&
      Object.keys(savedDraft.theme.shapes ?? {}).length === 19 &&
      th.draftSessionAtom.get() === null &&
      th.themeId.get() === 'relay' &&
      th.C.bg === rr.colors.bg &&
      th.C.accent === rr.colors.accent,
  )
  check(
    'saveDraftAsDraft persists library, clears backup, lists draft',
    th.listDraftThemes().some((t) => t.id === savedDraft.id) &&
      !store.map.has(th.themeStorageKeys.draftBackup) &&
      JSON.parse(store.map.get(th.themeStorageKeys.library) ?? '[]').some((t: ThemeDefinition) => t.id === savedDraft.id),
  )

  // saveDraft sets active persisted theme.
  let saveStore = await reset()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { bg: '#0A1A2A' }, shapes: { radiusComposer: 24 } })
  const saved = dr.saveDraft({ name: 'Ocean', author: 'Ada', tags: ['blue', 'calm'] })
  await th.flushThemePersistence()
  check(
    'saveDraft saves as saved, keeps applied live, persists active id',
    saved.theme.status === 'saved' &&
      saved.theme.author === 'Ada' &&
      saved.theme.tags?.join(',') === 'blue,calm' &&
      th.themeId.get() === saved.id &&
      th.C.bg === '#0A1A2A' &&
      th.S.radiusComposer === 24 &&
      th.draftSessionAtom.get() === null &&
      saveStore.map.get(th.themeStorageKeys.active) === saved.id &&
      th.listSavedThemes().some((t) => t.id === saved.id),
  )

  // publishDraft.
  await reset()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#FF3366' } })
  const published = dr.publishDraft({ name: 'Rose' })
  await th.flushThemePersistence()
  check(
    'publishDraft appears in listPublishedThemes with shareable export',
    published.theme.status === 'published' &&
      published.exported.status === 'published' &&
      published.exported.id === published.id &&
      Object.keys(published.exported.colors).length === 36 &&
      Object.keys(published.exported.shapes ?? {}).length === 19 &&
      th.listPublishedThemes().some((t) => t.id === published.id) &&
      th.themeId.get() === published.id &&
      th.draftSessionAtom.get() === null,
  )
  check(
    'publishDraft keeps builtin published list first',
    th.listPublishedThemes().slice(0, th.PUBLISHED_BUILTIN_THEMES.length).every((t, i) => t.id === th.PUBLISHED_BUILTIN_THEMES[i].id),
  )

  // cancel restores exact previous active (custom user theme).
  store = await reset()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { bg: '#111111' } })
  const activeCustom = dr.saveDraft({ name: 'Custom Active' })
  await th.flushThemePersistence()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { bg: '#ABCDEF', text: '#000000' } })
  check('draft edit changed live tokens away from active', th.C.bg === '#ABCDEF')
  const cancelled = dr.cancelDraft()
  check(
    'cancelDraft restores exact previous active live + clears backup',
    cancelled.restoredId === activeCustom.id &&
      cancelled.restoredName === 'Custom Active' &&
      th.themeId.get() === activeCustom.id &&
      th.C.bg === '#111111' &&
      th.draftSessionAtom.get() === null &&
      !store.map.has(th.themeStorageKeys.draftBackup),
  )

  // resume draft / saved / builtin.
  await reset()
  await th.setTheme('relay')
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#AABBCC' } })
  const draftToResume = dr.saveDraftAsDraft({ name: 'Resumable' })
  const resumedDraft = dr.resumeTheme(draftToResume.id)
  check(
    'resumeTheme(draft) opens a new session, removes old draft entry, applies live',
    resumedDraft.name === 'Resumable' &&
      resumedDraft.id !== draftToResume.id &&
      resumedDraft.previousActiveId === 'relay' &&
      th.C.accent === '#AABBCC' &&
      !th.listDraftThemes().some((t) => t.id === draftToResume.id),
  )
  const savedAgain = dr.saveDraft({ name: 'Resumable 2' })
  check('saving a resumed draft creates a new id', savedAgain.id !== draftToResume.id)
  const resumedBuiltin = dr.resumeTheme('daylight')
  check(
    'resumeTheme(saved/builtin) starts a remix draft',
    resumedBuiltin.name === 'Daylight Remix' &&
      resumedBuiltin.basedOn === 'daylight' &&
      resumedBuiltin.appearance === 'light' &&
      th.C.bg === daylight.colors.bg,
  )
  dr.cancelDraft()
  const resumedSaved = dr.resumeTheme(savedAgain.id)
  check(
    'resumeTheme(saved user theme) starts a remix draft',
    resumedSaved.basedOn === savedAgain.id && resumedSaved.name === 'Resumable 2 Remix',
  )
  dr.cancelDraft()
  expectThrow(() => dr.resumeTheme('missing-id'), /Unknown theme/)

  // deleteUserTheme restores mocheme when active.
  store = await reset()
  dr.beginDraft()
  const toDelete = dr.saveDraft({ name: 'Delete Me' })
  await th.flushThemePersistence()
  check('delete precondition: saved theme active', th.themeId.get() === toDelete.id)
  dr.deleteUserTheme(toDelete.id)
  await th.flushThemePersistence()
  check(
    'deleteUserTheme removes it and restores mocheme when active',
    !th.listSavedThemes().some((t) => t.id === toDelete.id) &&
      th.themeId.get() === 'mocheme' &&
      th.C.bg === '#0C0A18' &&
      store.map.get(th.themeStorageKeys.active) === 'mocheme',
  )

  // setTheme stashes an open draft instead of losing it.
  store = await reset()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#123456' } })
  await th.setTheme('relay')
  await th.flushThemePersistence()
  const stashedDrafts = th.listDraftThemes()
  check(
    'setTheme persists open draft to library as draft then applies selected theme',
    stashedDrafts.length === 1 &&
      th.themeId.get() === 'relay' &&
      th.C.accent === rr.colors.accent &&
      th.draftSessionAtom.get() === null &&
      !store.map.has(th.themeStorageKeys.draftBackup),
  )

  // loadTheme: restores active, migrates v1, folds draft backup into library.
  store = await reset()
  store.map.set(th.themeStorageKeys.legacy, 'relay')
  await th.loadTheme()
  await th.flushThemePersistence()
  check('loadTheme migrates legacy v1 active id', th.themeId.get() === 'relay' && th.C.accent === rr.colors.accent && store.map.get(th.themeStorageKeys.active) === 'relay')

  store = await reset()
  const backupSession: ThemeDraftSession = {
    id: 'draft-backup-1',
    name: 'Backup Draft',
    appearance: 'dark',
    basedOn: 'mocheme',
    colors: { accent: '#777777' },
    shapes: { radiusCard: 22 },
    revision: 3,
    history: [],
    cursor: 0,
    previousActiveId: 'mocheme',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  store.map.set(th.themeStorageKeys.draftBackup, JSON.stringify(backupSession))
  store.map.set(th.themeStorageKeys.active, 'mocheme')
  await th.loadTheme()
  await th.flushThemePersistence()
  check(
    'loadTheme folds persisted draft backup into library as draft without applying it live',
    th.themeId.get() === 'mocheme' &&
      th.C.accent === '#F79236' &&
      th.draftSessionAtom.get() === null &&
      th.listDraftThemes().some((t) => t.id === 'draft-backup-1' && t.name === 'Backup Draft') &&
      !store.map.has(th.themeStorageKeys.draftBackup),
  )

  // getThemeById + list helpers.
  await reset()
  check('getThemeById finds builtin', th.getThemeById('relay')?.definition.id === 'relay')
  check('getThemeById returns null for unknown', th.getThemeById('nope') === null)

  // ── Contrast ─────────────────────────────────────────────────────────────
  const lowContrast = th.resolveTheme({
    schemaVersion: 1,
    id: 'low',
    name: 'Low',
    appearance: 'dark',
    status: 'draft',
    colors: { bg: '#666666', text: '#777777' },
  })
  const lowReport = th.contrastReport(lowContrast)
  const textPair = lowReport.pairs.find((p) => p.label === 'text/bg')!
  check('contrastReport detects low contrast #777 on #666', typeof textPair.ratio === 'number' && textPair.ratio < 4.5 && textPair.aa === false && lowReport.warnings.some((w) => w.includes('text/bg') && /\d/.test(w)), `ratio=${textPair.ratio}`)
  const highContrast = th.resolveTheme({
    schemaVersion: 1,
    id: 'high',
    name: 'High',
    appearance: 'dark',
    status: 'draft',
    colors: { bg: '#000000', text: '#FFFFFF', accent: '#00FF00', onAccent: '#000000', red: '#FF8080', amber: '#FFE066', green: '#66FF99', textDim: '#DDDDDD', textMuted: '#BBBBBB' },
  })
  const highReport = th.contrastReport(highContrast)
  const goodPair = highReport.pairs.find((p) => p.label === 'text/bg')!
  check('contrastReport accepts good pairs with aa + aaa', goodPair.ratio !== null && goodPair.ratio > 20 && goodPair.aa === true && goodPair.aaa === true && !highReport.warnings.some((w) => w.includes('text/bg')))
  const transparentTheme = th.resolveTheme({
    schemaVersion: 1,
    id: 'transparent',
    name: 'Transparent',
    appearance: 'dark',
    status: 'draft',
    colors: { accent: 'rgba(0,0,0,0.5)' },
  })
  const transparentReport = th.contrastReport(transparentTheme)
  const accentPair = transparentReport.pairs.find((p) => p.label === 'accent/onAccent')!
  check('rgba/transparent pairs get null ratio and are skipped from warnings', accentPair.ratio === null && accentPair.aa === false && !transparentReport.warnings.some((w) => w.includes('accent/onAccent')))
  check('contrastReport has all 8 requested pairs', lowReport.pairs.map((p) => p.label).join(',') === 'text/bg,textDim/bg,textMuted/bg,accent/onAccent,accentText/bg,red/bg,amber/bg,green/bg')

  // ── RPC handler payloads ─────────────────────────────────────────────────
  await reset()
  const stateRes = await rpc('theme_get_state')
  const stateOut = parseOk(stateRes, 'theme_get_state')
  check(
    'theme_get_state works with no draft and includes guide + token vocabulary',
    stateOut.state.active.id === 'mocheme' &&
      stateOut.state.active.status === 'published' &&
      stateOut.state.draft === null &&
      stateOut.state.guide.colors.length === 36 &&
      stateOut.state.guide.shapes.length === 19 &&
      !!stateOut.state.guide.shapeLimits.tileSize &&
      /theme_get_state/.test(stateOut.state.guide.workflow) &&
      /theme_save/.test(stateOut.state.guide.workflow) &&
      stateOut.state.themes.published.some((t: any) => t.id === 'relay' && t.builtin === true) &&
      stateOut.state.contrast.pairs.length === 8,
  )

  const beginRes = rpc('theme_begin', { name: 'Agent Theme' })
  const beginOut = parseOk(beginRes, 'theme_begin')
  check(
    'theme_begin creates draft state applied live',
    beginOut.resumed === false &&
      beginOut.state.draft.name === 'Agent Theme' &&
      beginOut.state.draft.revision === 1 &&
      beginOut.state.draft.canUndo === false &&
      beginOut.state.draft.canRedo === false &&
      Object.keys(beginOut.state.draft.colors).length === 36 &&
      Object.keys(beginOut.state.draft.shapes).length === 19,
  )
  const beginAgain = parseOk(rpc('theme_begin', {}), 'theme_begin again')
  check('second theme_begin returns resumed=true with same draft', beginAgain.resumed === true && beginAgain.state.draft.id === beginOut.state.draft.id && beginAgain.state.draft.revision === 1)

  const patchOut = parseOk(rpc('theme_patch', { base_rev: 1, colors: { accent: '#00FF00' }, shapes: { radiusCard: 30 } }), 'theme_patch')
  check(
    'theme_patch response includes changed diff, warnings, contrast, revision, resolved tokens',
    patchOut.revision === 2 &&
      patchOut.changed.colors.accent.from === '#F79236' &&
      patchOut.changed.colors.accent.to === '#00FF00' &&
      patchOut.changed.colors.accentSoft?.to === 'rgba(0,255,0,0.12)' &&
      patchOut.changed.shapes.radiusCard.to === 30 &&
      Array.isArray(patchOut.warnings) &&
      patchOut.contrast.pairs.length === 8 &&
      patchOut.state.draft.colors.accent === '#00FF00' &&
      patchOut.state.draft.shapes.radiusCard === 30 &&
      th.C.accent === '#00FF00',
  )

  const conflictRes = rpc('theme_patch', { base_rev: 1, colors: { bg: '#000000' } })
  check(
    'theme_patch conflict returns is_error text with Revision conflict + current revision',
    conflictRes.is_error === true && conflictRes.text.includes('Revision conflict') && conflictRes.text.includes('2') && th.C.bg === '#0C0A18',
  )

  const validateOut = parseOk(rpc('theme_validate'), 'theme_validate')
  check('theme_validate returns contrast + warnings without erroring', validateOut.valid === true && validateOut.target === 'draft' && validateOut.contrast.pairs.length === 8 && Array.isArray(validateOut.warnings))
  const validateCandidate = parseOk(rpc('theme_validate', { colors: { bg: '#666666', text: '#777777' } }), 'theme_validate candidate')
  check('theme_validate candidate reports low-contrast warnings without applying', validateCandidate.warnings.some((w: string) => w.includes('text/bg')) && th.C.bg === '#0C0A18')

  const undoOut = parseOk(rpc('theme_undo'), 'theme_undo')
  check('theme_undo RPC restores state', undoOut.state.draft.revision === 3 && undoOut.state.draft.canRedo === true && undoOut.state.draft.colors.accent === '#F79236')
  const redoOut = parseOk(rpc('theme_redo'), 'theme_redo')
  check('theme_redo RPC reapplies state', redoOut.state.draft.revision === 4 && redoOut.state.draft.colors.accent === '#00FF00' && redoOut.state.draft.canRedo === false)

  const saveDraftOut = parseOk(rpc('theme_save_draft', { name: 'Agent Draft' }), 'theme_save_draft')
  check(
    'theme_save_draft restores previous active and closes draft',
    saveDraftOut.theme.status === 'draft' &&
      saveDraftOut.state.draft === null &&
      saveDraftOut.state.active.id === 'mocheme' &&
      th.themeId.get() === 'mocheme',
  )
  const listOut = parseOk(rpc('theme_list'), 'theme_list')
  check(
    'theme_list returns published/saved/drafts summaries',
    Array.isArray(listOut.published) &&
      listOut.published.some((t: any) => t.id === 'mocheme') &&
      listOut.drafts.some((t: any) => t.id === saveDraftOut.id),
  )

  const resumeOut = parseOk(rpc('theme_resume', { id: saveDraftOut.id }), 'theme_resume')
  check('theme_resume opens draft and removes old saved draft', resumeOut.state.draft?.name === 'Agent Draft' && !resumeOut.state.themes.drafts.some((t: any) => t.id === saveDraftOut.id))
  const saveOut = parseOk(rpc('theme_save', { name: 'Agent Saved' }), 'theme_save')
  check(
    'theme_save makes saved theme active and closes draft',
    saveOut.theme.status === 'saved' &&
      saveOut.state.active.id === saveOut.id &&
      saveOut.state.draft === null &&
      saveOut.state.themes.saved.some((t: any) => t.id === saveOut.id),
  )

  rpc('theme_begin', {})
  rpc('theme_patch', { base_rev: 1, colors: { accent: '#FF0088' } })
  const publishOut = parseOk(rpc('theme_publish', { name: 'Agent Published' }), 'theme_publish')
  check(
    'theme_publish returns exported definition and appears in published list',
    publishOut.exported.status === 'published' &&
      publishOut.theme.status === 'published' &&
      publishOut.state.themes.published.some((t: any) => t.id === publishOut.id) &&
      publishOut.state.active.id === publishOut.id,
  )

  rpc('theme_begin', {})
  rpc('theme_patch', { base_rev: 1, colors: { bg: '#222222' } })
  const cancelOut = parseOk(rpc('theme_cancel'), 'theme_cancel')
  check(
    'theme_cancel restores previous active',
    cancelOut.restoredId === publishOut.id &&
      cancelOut.state.draft === null &&
      cancelOut.state.active.id === publishOut.id &&
      th.C.bg !== '#222222',
  )

  // Error paths with no draft.
  for (const tool of ['theme_patch', 'theme_undo', 'theme_redo', 'theme_save', 'theme_save_draft', 'theme_publish', 'theme_cancel']) {
    const err = rpc(tool, {})
    check(`${tool} without a draft returns helpful error`, err.is_error === true && err.text.includes('No theme draft is open') && err.text.includes('theme_begin'), err.text)
  }
  rpc('theme_begin', {})
  const badColor = rpc('theme_patch', { base_rev: 1, colors: { accent: 'nope' } })
  check('theme_patch invalid color returns descriptive error', badColor.is_error === true && badColor.text.includes('accent') && badColor.text.includes('#RGB'))
  const badToken = rpc('theme_patch', { base_rev: 1, colors: { nope: '#fff' } })
  check('theme_patch unknown token returns error naming valid tokens', badToken.is_error === true && badToken.text.includes('Unknown color token "nope"') && badToken.text.includes('accent'))
  const badShape = rpc('theme_patch', { base_rev: 1, shapes: { assistantCard: 'yes' } })
  check('theme_patch invalid shape returns descriptive error', badShape.is_error === true && badShape.text.includes('assistantCard') && badShape.text.includes('boolean'))
  rpc('theme_cancel')
  const badResume = rpc('theme_resume', { id: 'does-not-exist' })
  check('theme_resume unknown id returns error', badResume.is_error === true && badResume.text.includes('Unknown theme'))
  const missingResume = rpc('theme_resume', {})
  check('theme_resume missing id returns error', missingResume.is_error === true && missingResume.text.includes('"id"'))

  const unknownTool = rpc('theme_bogus')
  check('unknown tool returns error listing available tools', unknownTool.is_error === true && unknownTool.text.includes('Available tools') && unknownTool.text.includes('theme_get_state') && unknownTool.text.includes('theme_list'))
  const malformed = ag.handleThemeRpcPayload('{not json')
  check('malformed payload returns is_error without throwing', malformed.is_error === true && malformed.text.includes('Invalid theme request JSON'))
  const notObj = ag.handleThemeRpcPayload('[]')
  check('non-object payload returns is_error', notObj.is_error === true && notObj.text.includes('Invalid theme request'))
  const noTool = ag.handleThemeRpcPayload('{}')
  check('missing tool returns is_error', noTool.is_error === true && noTool.text.includes('"tool"'))

  // Native bridge listener + fake emitter/module.
  await reset()
  const fakeBridge = makeFakeBridge()
  const fakeEmitter = makeFakeEmitter()
  ag._useThemeAgentForTests(fakeBridge.module, fakeEmitter.emitter)
  ag.initThemeAgentBridge()
  ag.initThemeAgentBridge()
  check('bridge listener arms exactly once', fakeEmitter.listenerCount('mochThemeRpc') === 1)
  fakeEmitter.emit('mochThemeRpc', { id: 'r1', payload: JSON.stringify({ tool: 'theme_get_state', args: {} }) })
  check('listener replies through ThemeBridge.reply with success envelope', fakeBridge.replies.length === 1 && fakeBridge.replies[0].id === 'r1')
  const replyEnv = JSON.parse(fakeBridge.replies[0].responseJson)
  check('reply envelope is {text, is_error:false} with JSON state text', replyEnv.is_error === false && JSON.parse(replyEnv.text).state.guide.colors.length === 36)

  fakeEmitter.emit('mochThemeRpc', { id: 'r2', payload: '{bad json' })
  const errorEnv = JSON.parse(fakeBridge.replies[1].responseJson)
  check('listener answers malformed payload with error envelope without throwing', fakeBridge.replies[1].id === 'r2' && errorEnv.is_error === true && errorEnv.text.includes('Invalid theme request JSON'))

  let threw = false
  try {
    fakeEmitter.emit('mochThemeRpc', null)
    fakeEmitter.emit('mochThemeRpc', { id: '', payload: 'x' })
    fakeEmitter.emit('mochThemeRpc', { id: 'r3', payload: JSON.stringify({ tool: 'theme_bogus' }) })
  } catch {
    threw = true
  }
  check('listener never throws on bad events and replies errors', !threw && fakeBridge.replies.length === 3 && JSON.parse(fakeBridge.replies[2].responseJson).is_error === true)

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((e) => {
  console.error('test-theme crashed:', e)
  process.exit(1)
})
