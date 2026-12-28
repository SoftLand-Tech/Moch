// Unit tests for the dynamic theme engine (src/lib/theme.ts), draft session
// lifecycle (src/lib/themeDraft.ts), and the moch-theme MCP RPC handler
// (src/lib/themeAgent.ts). No RN, no device: storage is injected in-memory and
// the native module/emitter are fakes.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
  th._clearCommitHistoryForTests()
  th.draftSessionAtom.set(null)
  th.userThemesAtom.set([])
  th.themeId.set('mocheme')
  const mocheme = th.BUILTIN_THEMES.find((t) => t.id === 'mocheme')!
  th.applyResolvedTheme(th.resolveTheme(mocheme))
  await th.flushThemeExtras()
  await th.flushThemePersistence()
  return store
}

async function rpc(tool: string, args: Record<string, unknown> = {}) {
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
    'mocheme/relay preserve expanded token defaults',
    mr.colors.shadow === '#000000' &&
      mr.colors.scrimSoft === 'rgba(0,0,0,0.28)' &&
      mr.colors.scrimModal === 'rgba(0,0,0,0.62)' &&
      mr.colors.amberBorder === 'rgba(245,165,36,0.35)' &&
      mr.colors.greenBorder === 'rgba(74,222,128,0.3)' &&
      mr.colors.redBorder === 'rgba(255,90,90,0.35)' &&
      mr.colors.onDanger === '#FFFFFF' &&
      mr.colors.terminalBg === '#050807' &&
      mr.colors.terminalBorder === 'rgba(127,199,154,0.42)' &&
      mr.colors.terminalHairline === 'rgba(127,199,154,0.14)' &&
      rr.colors.amberBorder === mr.colors.amberBorder &&
      rr.colors.terminalBg === mr.colors.terminalBg,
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
  check('Palette has 46 tokens and Shape has 19', Object.keys(mr.colors).length === 46 && Object.keys(mr.shapes).length === 19)
  check(
    'resolved defaults: fonts inter/jetbrains scale 1, wallpaper none, icons lucide',
    mr.fonts.body === 'inter' &&
      mr.fonts.mono === 'jetbrains-mono' &&
      mr.fonts.scale === 1 &&
      mr.wallpaper.kind === 'none' &&
      mr.icons.pack === 'lucide',
  )
  check(
    'theme constants export wallpaper presets and bundled font families',
    th.WALLPAPER_PRESET_IDS.join(',') === 'aurora,sunrise,forest,dusk,ocean,paper' &&
      th.BUNDLED_BODY_FONT_IDS.join(',') === 'inter,lora,space-grotesk' &&
      th.BUNDLED_MONO_FONT_IDS.join(',') === 'jetbrains-mono,fira-code' &&
      th.BUNDLED_FONT_FILES.lora.bold === 'Lora_700Bold' &&
      th.BUNDLED_FONT_FILES['fira-code'].medium === 'FiraCode_500Medium',
  )
  check(
    'THEME_OPTIONS exposes the base + four flavor quick themes with derived swatches',
    th.THEME_OPTIONS.length === 6 &&
      th.THEME_OPTIONS.map((o) => o.id).join(',') === 'mocheme,relay,matcha,sakura,espresso,cream' &&
      th.THEME_OPTIONS[0].swatches[1] === mr.colors.accent &&
      th.THEME_OPTIONS[1].swatches[0] === rr.colors.bg &&
      th.THEME_OPTIONS.every((o) => o.swatches.length === 4),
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
    'partial theme derives status soft tints + borders from text/seeds',
    pr.colors.redSoft === 'rgba(255,68,68,0.12)' &&
      pr.colors.amberSoft === 'rgba(255,176,32,0.12)' &&
      pr.colors.greenTint === 'rgba(34,197,94,0.12)' &&
      pr.colors.redBorder === 'rgba(255,68,68,0.35)' &&
      pr.colors.amberBorder === 'rgba(255,176,32,0.35)' &&
      pr.colors.greenBorder === 'rgba(34,197,94,0.3)' &&
      pr.colors.terminalBorder === 'rgba(34,197,94,0.42)' &&
      pr.colors.terminalHairline === 'rgba(34,197,94,0.14)' &&
      pr.colors.terminalBg === '#0A0A0A' &&
      th.isValidColor(pr.colors.onDanger) &&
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

  // Expanded extras validation + normalization.
  const fontsPatch = th.validateThemePatch({
    fonts: { body: 'lora', mono: 'custom:fonts/MyMono.otf', scale: 9 },
  })
  check(
    'fonts validation accepts bundled/custom refs and clamps scale',
    fontsPatch.fonts?.body === 'lora' &&
      fontsPatch.fonts?.mono === 'custom:fonts/MyMono.otf' &&
      fontsPatch.fonts?.scale === 1.25,
  )
  const scaleLow = th.validateThemePatch({ fonts: { scale: 0.1 } })
  check('font scale clamps low to 0.85', scaleLow.fonts?.scale === 0.85)
  expectThrow(() => th.validateThemePatch({ fonts: { body: 'comic-sans' } }), /Invalid font family for "body"/)
  expectThrow(() => th.validateThemePatch({ fonts: { body: 'custom:fonts/../evil.ttf' } }), /Invalid font family/)
  expectThrow(() => th.validateThemePatch({ fonts: { mono: 'custom:fonts/sub/dir.ttf' } }), /Invalid font family/)
  expectThrow(() => th.validateThemePatch({ fonts: { body: 'custom:fonts/a.woff' } }), /Invalid font family/)
  expectThrow(() => th.validateThemePatch({ fonts: { scale: 'big' } }), /Invalid font scale/)
  expectThrow(() => th.validateThemePatch({ fonts: { nope: 'lora' } }), /Unknown font field "nope"/)

  const validWall = th.validateThemePatch({
    wallpaper: { kind: 'preset', preset: 'aurora', shade: 2, opacity: -1 },
  })
  check(
    'wallpaper preset validation clamps shade/opacity',
    validWall.wallpaper?.kind === 'preset' &&
      validWall.wallpaper.shade === 0.9 &&
      validWall.wallpaper.opacity === 0,
  )
  const normWall = th.normalizeWallpaper({ kind: 'preset', preset: 'dusk' })
  check(
    'wallpaper normalization defaults shade 0.35 opacity 1',
    normWall.kind === 'preset' && normWall.shade === 0.35 && normWall.opacity === 1,
  )
  const imageWall = th.resolveTheme({
    schemaVersion: 1,
    id: 'wp',
    name: 'Wp',
    appearance: 'dark',
    status: 'draft',
    colors: {},
    wallpaper: { kind: 'image', source: 'custom:images/bg.jpg' },
  })
  check(
    'image wallpaper resolves normalized with defaults',
    imageWall.wallpaper.kind === 'image' &&
      imageWall.wallpaper.source === 'custom:images/bg.jpg' &&
      imageWall.wallpaper.shade === 0.35 &&
      imageWall.wallpaper.opacity === 1,
  )
  expectThrow(() => th.validateThemePatch({ wallpaper: { kind: 'preset' } }), /Invalid wallpaper preset/)
  expectThrow(
    () => th.validateThemePatch({ wallpaper: { kind: 'preset', preset: 'nope' } }),
    /Invalid wallpaper preset/,
  )
  expectThrow(
    () => th.validateThemePatch({ wallpaper: { kind: 'image', source: 'custom:images/../x.jpg' } }),
    /Invalid wallpaper image source/,
  )
  expectThrow(
    () => th.validateThemePatch({ wallpaper: { kind: 'image', source: 'custom:images/x.gif' } }),
    /Invalid wallpaper image source/,
  )
  expectThrow(
    () => th.validateThemePatch({ wallpaper: { kind: 'none', shade: 0.2 } }),
    /Unknown wallpaper field/,
  )
  expectThrow(
    () => th.validateThemePatch({ wallpaper: { kind: 'preset', preset: 'aurora', nope: 1 } }),
    /Unknown wallpaper field/,
  )
  expectThrow(() => th.validateThemePatch({ wallpaper: { kind: 'weird' } }), /Invalid wallpaper kind/)
  expectThrow(
    () => th.validateThemePatch({ wallpaper: { kind: 'preset', preset: 'aurora', shade: 'x' } }),
    /Invalid wallpaper shade/,
  )

  const iconsPatch = th.validateThemePatch({ icons: { pack: 'custom:icons/My_Pack-1' } })
  check(
    'icons validation accepts lucide/ionicons/custom pack',
    iconsPatch.icons?.pack === 'custom:icons/My_Pack-1' &&
      th.validateThemePatch({ icons: { pack: 'lucide' } }).icons?.pack === 'lucide' &&
      th.validateThemePatch({ icons: { pack: 'ionicons' } }).icons?.pack === 'ionicons',
  )
  expectThrow(
    () => th.validateThemePatch({ icons: { pack: 'custom:icons/../evil' } }),
    /Invalid icon pack/,
  )
  expectThrow(() => th.validateThemePatch({ icons: { pack: 'custom:icons/a/b' } }), /Invalid icon pack/)
  expectThrow(() => th.validateThemePatch({ icons: { pack: 'emoji' } }), /Invalid icon pack/)
  expectThrow(() => th.validateThemePatch({ icons: { other: 'x' } }), /Unknown icon field/)

  const noMochi = th.resolveTheme({
    schemaVersion: 1,
    id: 'nomochi',
    name: 'No Mochi',
    appearance: 'dark',
    status: 'draft',
    colors: {},
    shapes: { mochiIcons: false },
  })
  check(
    'theme with mochiIcons false and no icons defaults to ionicons',
    noMochi.icons.pack === 'ionicons' && noMochi.shapes.mochiIcons === false,
  )
  const explicitLucide = th.resolveTheme({
    schemaVersion: 1,
    id: 'expl',
    name: 'Explicit Lucide',
    appearance: 'dark',
    status: 'draft',
    colors: {},
    shapes: { mochiIcons: false },
    icons: { pack: 'lucide' },
  })
  check(
    'explicit icons.pack overrides shapes.mochiIcons sync',
    explicitLucide.icons.pack === 'lucide' && explicitLucide.shapes.mochiIcons === true,
  )
  const extrasPartial = th.resolveTheme({
    schemaVersion: 1,
    id: 'extras-partial',
    name: 'Extras Partial',
    appearance: 'dark',
    status: 'draft',
    colors: {},
    fonts: { body: 'lora' },
    wallpaper: { kind: 'preset', preset: 'dusk' },
    icons: { pack: 'ionicons' },
  })
  check(
    'partial fonts/wallpaper/icons merge over defaults and normalize',
    extrasPartial.fonts.body === 'lora' &&
      extrasPartial.fonts.mono === 'jetbrains-mono' &&
      extrasPartial.fonts.scale === 1 &&
      extrasPartial.wallpaper.kind === 'preset' &&
      extrasPartial.wallpaper.preset === 'dusk' &&
      extrasPartial.wallpaper.shade === 0.35 &&
      extrasPartial.wallpaper.opacity === 1 &&
      extrasPartial.icons.pack === 'ionicons' &&
      extrasPartial.shapes.mochiIcons === false,
  )
  check(
    'fonts/wallpaper/icons carried into resolved definition',
    extrasPartial.definition.fonts?.body === 'lora' &&
      extrasPartial.definition.wallpaper?.kind === 'preset' &&
      extrasPartial.definition.icons?.pack === 'ionicons',
  )

  // ── Draft lifecycle ──────────────────────────────────────────────────────
  let store = await reset()
  const began = dr.beginDraft()
  check(
    'beginDraft edits active builtin in place: same id/name/status, revision 1, history 1, live applied',
    began.name === 'Mocheme' &&
      began.id === 'mocheme' &&
      began.basedOn === undefined &&
      began.editingId === 'mocheme' &&
      began.editingStatus === 'published' &&
      began.previousActiveId === 'mocheme' &&
      began.revision === 1 &&
      began.history.length === 1 &&
      began.cursor === 0 &&
      began.fonts.body === 'inter' &&
      began.fonts.mono === 'jetbrains-mono' &&
      began.fonts.scale === 1 &&
      began.wallpaper.kind === 'none' &&
      began.icons.pack === 'lucide' &&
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
    patched.contrast.pairs.length === 14 &&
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
    'beginDraft(base builtin) edits that builtin in place (same id/name/status, live)',
    fromBase.basedOn === undefined &&
      fromBase.appearance === 'light' &&
      fromBase.editingId === 'daylight' &&
      fromBase.editingStatus === 'published' &&
      fromBase.id === 'daylight' &&
      fromBase.name === 'Daylight' &&
      th.themeAppearance.get() === 'light' &&
      th.C.bg === daylight.colors.bg,
  )
  await dr.cancelDraft()
  const copyFromBase = dr.beginDraft({ base: 'daylight', as_new: true })
  check(
    'beginDraft(base builtin, as_new:true) creates a Remix copy draft with no editingId',
    copyFromBase.basedOn === 'daylight' &&
      copyFromBase.appearance === 'light' &&
      copyFromBase.editingId === undefined &&
      copyFromBase.id.startsWith('custom-') &&
      copyFromBase.name === 'Daylight Remix' &&
      copyFromBase.fonts.body === 'inter' &&
      copyFromBase.wallpaper.kind === 'none' &&
      copyFromBase.icons.pack === 'lucide' &&
      th.C.bg === daylight.colors.bg,
  )
  await dr.cancelDraft()

  // save_draft restores previous active.
  store = await reset()
  await th.setTheme('relay')
  await th.flushThemePersistence()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#FF8800' } })
  const savedDraft = await dr.saveDraftAsDraft({ name: 'Saved Draft Theme' })
  await th.flushThemePersistence()
  check(
    'saveDraftAsDraft stores full resolved draft + restores previous active live',
    savedDraft.updated === false &&
      savedDraft.theme.status === 'draft' &&
      savedDraft.theme.name === 'Saved Draft Theme' &&
      Object.keys(savedDraft.theme.colors).length === 46 &&
      Object.keys(savedDraft.theme.shapes ?? {}).length === 19 &&
      savedDraft.theme.fonts?.body === 'inter' &&
      savedDraft.theme.wallpaper?.kind === 'none' &&
      savedDraft.theme.icons?.pack === 'lucide' &&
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
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { bg: '#0A1A2A' }, shapes: { radiusComposer: 24 } })
  const saved = await dr.saveDraft({ name: 'Ocean', author: 'Ada', tags: ['blue', 'calm'] })
  await th.flushThemePersistence()
  check(
    'saveDraft saves as saved, keeps applied live, persists active id',
    saved.updated === false &&
      saved.theme.status === 'saved' &&
      saved.theme.author === 'Ada' &&
      saved.theme.tags?.join(',') === 'blue,calm' &&
      saved.theme.fonts?.body === 'inter' &&
      saved.theme.icons?.pack === 'lucide' &&
      th.themeId.get() === saved.id &&
      th.C.bg === '#0A1A2A' &&
      th.S.radiusComposer === 24 &&
      th.draftSessionAtom.get() === null &&
      saveStore.map.get(th.themeStorageKeys.active) === saved.id &&
      th.listSavedThemes().some((t) => t.id === saved.id),
  )

  // publishDraft.
  await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#FF3366' } })
  const published = await dr.publishDraft({ name: 'Rose' })
  await th.flushThemePersistence()
  check(
    'publishDraft appears in listPublishedThemes with shareable export',
    published.updated === false &&
      published.theme.status === 'published' &&
      published.exported.status === 'published' &&
      published.exported.id === published.id &&
      Object.keys(published.exported.colors).length === 46 &&
      Object.keys(published.exported.shapes ?? {}).length === 19 &&
      th.listPublishedThemes().some((t) => t.id === published.id) &&
      th.themeId.get() === published.id &&
      th.draftSessionAtom.get() === null,
  )
  check(
    'publishDraft lists the user-published theme first without duplicates',
    th.listPublishedThemes()[0]?.id === published.id &&
      th.listPublishedThemes().filter((t) => t.id === published.id).length === 1 &&
      th.PUBLISHED_BUILTIN_THEMES.every((b) => th.listPublishedThemes().some((t) => t.id === b.id)),
  )

  // cancel restores exact previous active (custom user theme).
  store = await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { bg: '#111111' } })
  const activeCustom = await dr.saveDraft({ name: 'Custom Active' })
  await th.flushThemePersistence()
  dr.beginDraft()
  const activeEditing = dr.draftSessionAtom.get()!
  check(
    'beginDraft with no base edits active saved user theme in place',
    activeEditing.editingId === activeCustom.id &&
      activeEditing.editingStatus === 'saved' &&
      activeEditing.name === 'Custom Active',
  )
  dr.patchDraft({ base_rev: 1, colors: { bg: '#ABCDEF', text: '#000000' } })
  check('draft edit changed live tokens away from active', th.C.bg === '#ABCDEF')
  const cancelled = await dr.cancelDraft()
  await th.flushThemePersistence()
  check(
    'cancelDraft restores exact previous active live + clears backup',
    cancelled.restoredId === activeCustom.id &&
      cancelled.restoredName === 'Custom Active' &&
      th.themeId.get() === activeCustom.id &&
      th.C.bg === '#111111' &&
      th.draftSessionAtom.get() === null &&
      !store.map.has(th.themeStorageKeys.draftBackup),
  )

  // resume user themes in place (draft -> saved promotion) + explicit copy.
  await reset()
  await th.setTheme('relay')
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#AABBCC' } })
  const draftToResume = await dr.saveDraftAsDraft({ name: 'Resumable' })
  const resumedDraft = dr.resumeTheme(draftToResume.id)
  check(
    'resumeTheme(draft) edits in place: same id/name, library entry stays, applies live',
    resumedDraft.editingId === draftToResume.id &&
      resumedDraft.editingStatus === 'draft' &&
      resumedDraft.id === draftToResume.id &&
      resumedDraft.name === 'Resumable' &&
      resumedDraft.previousActiveId === 'relay' &&
      th.C.accent === '#AABBCC' &&
      th.listDraftThemes().some((t) => t.id === draftToResume.id) &&
      th.listDraftThemes().length === 1,
  )
  const savedAgain = await dr.saveDraft({ name: 'Resumable 2' })
  check(
    'saving a resumed draft promotes the same draft id to saved (no duplicate)',
    savedAgain.id === draftToResume.id &&
      savedAgain.updated === true &&
      savedAgain.theme.status === 'saved' &&
      th.listSavedThemes().some((t) => t.id === draftToResume.id) &&
      !th.listDraftThemes().some((t) => t.id === draftToResume.id) &&
      th.themeId.get() === 'relay',
  )
  const resumedBuiltin = dr.resumeTheme('daylight')
  check(
    'resumeTheme(builtin) edits the builtin in place (same id/name/status, light appearance)',
    resumedBuiltin.name === 'Daylight' &&
      resumedBuiltin.id === 'daylight' &&
      resumedBuiltin.basedOn === undefined &&
      resumedBuiltin.editingId === 'daylight' &&
      resumedBuiltin.editingStatus === 'published' &&
      resumedBuiltin.appearance === 'light' &&
      th.C.bg === daylight.colors.bg,
  )
  await dr.cancelDraft()
  const resumedBuiltinCopy = dr.beginDraft({ base: 'daylight', as_new: true })
  check(
    'resumeTheme(builtin, {as_new:true}) starts a Remix copy draft with no editingId',
    resumedBuiltinCopy.name === 'Daylight Remix' &&
      resumedBuiltinCopy.basedOn === 'daylight' &&
      resumedBuiltinCopy.editingId === undefined &&
      resumedBuiltinCopy.appearance === 'light' &&
      resumedBuiltinCopy.fonts.body === 'inter' &&
      resumedBuiltinCopy.wallpaper.kind === 'none' &&
      resumedBuiltinCopy.icons.pack === 'lucide' &&
      th.C.bg === daylight.colors.bg,
  )
  await dr.cancelDraft()
  const resumedSaved = dr.resumeTheme(savedAgain.id)
  check(
    'resumeTheme(saved user theme) edits it in place (same id/name/status)',
    resumedSaved.editingId === savedAgain.id &&
      resumedSaved.editingStatus === 'saved' &&
      resumedSaved.id === savedAgain.id &&
      resumedSaved.name === 'Resumable 2' &&
      th.listSavedThemes().some((t) => t.id === savedAgain.id),
  )
  await dr.cancelDraft()
  const copyDraft = dr.beginDraft({ base: savedAgain.id, as_new: true })
  check(
    'resumeTheme(saved, {as_new:true}) starts a copy draft with Remix name and no editingId',
    copyDraft.editingId === undefined &&
      copyDraft.id !== savedAgain.id &&
      copyDraft.name === 'Resumable 2 Remix' &&
      copyDraft.basedOn === savedAgain.id,
  )
  const copiedSaved = await dr.saveDraft({ name: 'Resumable Copy' })
  check(
    'saving an explicit copy creates a new id and leaves original untouched',
    copiedSaved.id !== savedAgain.id &&
      copiedSaved.updated === false &&
      th.userThemesAtom.get().some((t) => t.id === savedAgain.id && t.name === 'Resumable 2') &&
      th.listSavedThemes().filter((t) => t.name.startsWith('Resumable')).length === 2,
  )
  expectThrow(() => dr.resumeTheme('missing-id'), /Unknown theme/)

  // ── In-place editing of existing user themes ─────────────────────────────
  // 1. Active saved theme: beginDraft() edits it in place, saveDraft() keeps id.
  await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { bg: '#10151F' } })
  const inPlaceX = await dr.saveDraft({ name: 'In Place' })
  await th.flushThemePersistence()
  const xVersion = inPlaceX.theme.version ?? 1
  const xCreatedAt = inPlaceX.theme.createdAt
  const savedCountBefore = th.listSavedThemes().length
  const activeSession = dr.beginDraft()
  check(
    'beginDraft(no base, active saved user theme) edits in place: editingId/name/metadata/live',
    activeSession.editingId === inPlaceX.id &&
      activeSession.editingStatus === 'saved' &&
      activeSession.id === inPlaceX.id &&
      activeSession.name === 'In Place' &&
      activeSession.basedOn === inPlaceX.theme.basedOn &&
      activeSession.previousActiveId === inPlaceX.id &&
      th.C.bg === '#10151F',
  )
  dr.patchDraft({ base_rev: 1, colors: { accent: '#00AEEF' } })
  const inPlaceSaved = await dr.saveDraft()
  await th.flushThemePersistence()
  check(
    'saveDraft after in-place begin keeps same id, status saved, bumps version, no duplicate',
    inPlaceSaved.id === inPlaceX.id &&
      inPlaceSaved.updated === true &&
      inPlaceSaved.theme.status === 'saved' &&
      inPlaceSaved.theme.colors.accent === '#00AEEF' &&
      inPlaceSaved.theme.version === xVersion + 1 &&
      inPlaceSaved.theme.createdAt === xCreatedAt &&
      th.themeId.get() === inPlaceX.id &&
      th.listSavedThemes().length === savedCountBefore &&
      th.listSavedThemes().filter((t) => t.id === inPlaceX.id).length === 1 &&
      th.listSavedThemes().find((t) => t.id === inPlaceX.id)?.colors.accent === '#00AEEF' &&
      th.draftSessionAtom.get() === null,
  )

  // 2. beginDraft({base: X}) from another active theme edits X in place; cancel/save.
  await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { bg: '#12161C' } })
  const targetX = await dr.saveDraft({
    name: 'Target X',
    description: 'desc X',
    author: 'Me',
    tags: ['alpha', 'beta'],
  })
  await th.flushThemePersistence()
  await th.setTheme('relay')
  await th.flushThemePersistence()
  const xBefore = th.userThemesAtom.get().find((t) => t.id === targetX.id)!
  const baseSession = dr.beginDraft({ base: targetX.id })
  check(
    'beginDraft(base user theme) edits X in place while a different theme is active',
    baseSession.editingId === targetX.id &&
      baseSession.editingStatus === 'saved' &&
      baseSession.id === targetX.id &&
      baseSession.name === 'Target X' &&
      baseSession.description === 'desc X' &&
      baseSession.author === 'Me' &&
      baseSession.tags?.join(',') === 'alpha,beta' &&
      baseSession.previousActiveId === 'relay' &&
      th.themeId.get() === 'relay' &&
      th.C.bg === '#12161C',
  )
  dr.patchDraft({ base_rev: 1, colors: { accent: '#FF0000' } })
  check('in-place patch previews live', th.C.accent === '#FF0000')
  const baseCancelled = await dr.cancelDraft()
  const xAfterCancel = th.userThemesAtom.get().find((t) => t.id === targetX.id)!
  check(
    'cancelDraft leaves the edited library theme untouched and restores previous active',
    baseCancelled.restoredId === 'relay' &&
      th.themeId.get() === 'relay' &&
      th.C.accent === rr.colors.accent &&
      xAfterCancel.colors.accent === xBefore.colors.accent &&
      xAfterCancel.version === xBefore.version &&
      xAfterCancel.updatedAt === xBefore.updatedAt &&
      xAfterCancel.name === 'Target X' &&
      xAfterCancel.status === 'saved',
  )
  dr.beginDraft({ base: targetX.id })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#123456' } })
  const baseSaved = await dr.saveDraft()
  await th.flushThemePersistence()
  check(
    'saveDraft after beginDraft(base X) updates X and makes it active',
    baseSaved.id === targetX.id &&
      baseSaved.updated === true &&
      baseSaved.theme.status === 'saved' &&
      baseSaved.theme.colors.accent === '#123456' &&
      baseSaved.theme.description === 'desc X' &&
      baseSaved.theme.author === 'Me' &&
      baseSaved.theme.tags?.join(',') === 'alpha,beta' &&
      baseSaved.theme.version === (xBefore.version ?? 1) + 1 &&
      th.themeId.get() === 'relay' &&
      th.userThemesAtom.get().length === 1 &&
      th.listSavedThemes().length === 1,
  )

  // 3. Published theme edited in place: saveDraft and publishDraft keep id/status published.
  await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#AA0000' } })
  const pubP = await dr.publishDraft({ name: 'Published P' })
  await th.flushThemePersistence()
  const pubP0 = th.userThemesAtom.get().find((t) => t.id === pubP.id)!
  const pubSession = dr.beginDraft({ base: pubP.id })
  check(
    'beginDraft(base published theme) edits in place (editingStatus published)',
    pubSession.editingId === pubP.id &&
      pubSession.editingStatus === 'published' &&
      pubSession.id === pubP.id &&
      pubSession.name === 'Published P' &&
      pubSession.previousActiveId === pubP.id,
  )
  dr.patchDraft({ base_rev: 1, colors: { accent: '#BB0000' } })
  const pubSaved = await dr.saveDraft()
  await th.flushThemePersistence()
  check(
    'saveDraft on in-place published theme keeps published status + same id',
    pubSaved.id === pubP.id &&
      pubSaved.updated === true &&
      pubSaved.theme.status === 'published' &&
      pubSaved.theme.colors.accent === '#BB0000' &&
      pubSaved.theme.version === (pubP0.version ?? 1) + 1 &&
      th.listPublishedThemes().filter((t) => t.id === pubP.id).length === 1 &&
      th.listPublishedThemes().find((t) => t.id === pubP.id)?.colors.accent === '#BB0000' &&
      !th.listSavedThemes().some((t) => t.id === pubP.id) &&
      th.themeId.get() === pubP.id,
  )
  const pubResume = dr.resumeTheme(pubP.id)
  check(
    'resumeTheme(published user theme) edits in place with editingStatus published',
    pubResume.editingId === pubP.id &&
      pubResume.editingStatus === 'published' &&
      pubResume.name === 'Published P',
  )
  dr.patchDraft({ base_rev: 1, colors: { accent: '#CC0000' } })
  const pubAgain = await dr.publishDraft()
  await th.flushThemePersistence()
  check(
    'publishDraft on in-place published theme updates same id (no duplicate)',
    pubAgain.id === pubP.id &&
      pubAgain.updated === true &&
      pubAgain.theme.status === 'published' &&
      pubAgain.theme.colors.accent === '#CC0000' &&
      pubAgain.exported.id === pubP.id &&
      th.listPublishedThemes().filter((t) => t.id === pubP.id).length === 1 &&
      th.userThemesAtom.get().filter((t) => t.id === pubP.id).length === 1 &&
      th.themeId.get() === pubP.id,
  )

  // 4. Saved draft resumed in place; saveDraftAsDraft preserves existing statuses.
  await reset()
  await th.setTheme('relay')
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#0F0F0F' } })
  const draftD = await dr.saveDraftAsDraft({ name: 'Draft D' })
  const dOpen = dr.resumeTheme(draftD.id)
  check(
    'resumeTheme(draft D) edits in place keeping same id/name and library entry while open',
    dOpen.editingId === draftD.id &&
      dOpen.editingStatus === 'draft' &&
      dOpen.id === draftD.id &&
      dOpen.name === 'Draft D' &&
      dOpen.previousActiveId === 'relay' &&
      th.listDraftThemes().some((t) => t.id === draftD.id) &&
      th.listDraftThemes().length === 1,
  )
  dr.patchDraft({ base_rev: 1, colors: { accent: '#101010' } })
  const dPromoted = await dr.saveDraft()
  await th.flushThemePersistence()
  check(
    'saveDraft promotes resumed draft D to saved with same id (no duplicate)',
    dPromoted.id === draftD.id &&
      dPromoted.updated === true &&
      dPromoted.theme.status === 'saved' &&
      dPromoted.theme.colors.accent === '#101010' &&
      th.listSavedThemes().filter((t) => t.id === draftD.id).length === 1 &&
      !th.listDraftThemes().some((t) => t.id === draftD.id) &&
      th.themeId.get() === 'relay',
  )
  await reset()
  dr.beginDraft({ as_new: true })
  const pubKeep = await dr.publishDraft({ name: 'Pub Keep' })
  await th.flushThemePersistence()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#AB0000' } })
  const pubKeepSaved = await dr.saveDraftAsDraft()
  await th.flushThemePersistence()
  check(
    'saveDraftAsDraft on in-place published target forks a draft copy and leaves the target untouched',
    pubKeepSaved.id !== pubKeep.id &&
      pubKeepSaved.updated === false &&
      pubKeepSaved.theme.status === 'draft' &&
      pubKeepSaved.theme.colors.accent === '#AB0000' &&
      th.listPublishedThemes().filter((t) => t.id === pubKeep.id).length === 1 &&
      th.listPublishedThemes().find((t) => t.id === pubKeep.id)?.colors.accent !== '#AB0000' &&
      th.listDraftThemes().some((t) => t.id === pubKeepSaved.id) &&
      th.draftSessionAtom.get() === null &&
      th.themeId.get() === pubKeep.id &&
      th.C.accent !== '#AB0000',
  )
  await reset()
  dr.beginDraft({ as_new: true })
  const savedKeep = await dr.saveDraft({ name: 'Saved Keep' })
  await th.flushThemePersistence()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#AC0000' } })
  const savedKeepSaved = await dr.saveDraftAsDraft()
  await th.flushThemePersistence()
  check(
    'saveDraftAsDraft on in-place saved target forks a draft copy and leaves the target untouched',
    savedKeepSaved.id !== savedKeep.id &&
      savedKeepSaved.updated === false &&
      savedKeepSaved.theme.status === 'draft' &&
      savedKeepSaved.theme.colors.accent === '#AC0000' &&
      th.listSavedThemes().filter((t) => t.id === savedKeep.id).length === 1 &&
      th.listSavedThemes().find((t) => t.id === savedKeep.id)?.colors.accent !== '#AC0000' &&
      th.listDraftThemes().some((t) => t.id === savedKeepSaved.id) &&
      th.themeId.get() === savedKeep.id &&
      th.C.accent !== '#AC0000',
  )

  // 5. Explicit copies (as_new) and builtins create a new draft with a new id.
  await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#AAAAAA' } })
  const originalX = await dr.saveDraft({ name: 'Original X' })
  await th.flushThemePersistence()
  const originalXDef = th.userThemesAtom.get().find((t) => t.id === originalX.id)!
  const copySession = dr.beginDraft({ base: originalX.id, as_new: true })
  check(
    'beginDraft(base user, as_new:true) creates Remix copy with no editingId',
    copySession.editingId === undefined &&
      copySession.id !== originalX.id &&
      copySession.name === 'Original X Remix' &&
      copySession.basedOn === originalX.id &&
      copySession.previousActiveId === originalX.id &&
      th.draftSessionAtom.get()?.editingId === undefined,
  )
  dr.patchDraft({ base_rev: 1, colors: { accent: '#BBBBBB' } })
  const copySaved = await dr.saveDraft({ name: 'Copy One' })
  await th.flushThemePersistence()
  check(
    'saving an as_new copy creates new id leaving original untouched',
    copySaved.id !== originalX.id &&
      copySaved.updated === false &&
      th.listSavedThemes().length === 2 &&
      th.userThemesAtom.get().find((t) => t.id === originalX.id)?.colors.accent === originalXDef.colors.accent &&
      th.userThemesAtom.get().find((t) => t.id === originalX.id)?.name === 'Original X' &&
      th.userThemesAtom.get().find((t) => t.id === copySaved.id)?.colors.accent === '#BBBBBB',
  )
  const copyResume = dr.beginDraft({ base: originalX.id, as_new: true })
  check(
    'resumeTheme(user, {as_new:true}) creates Remix copy with no editingId',
    copyResume.editingId === undefined &&
      copyResume.id !== originalX.id &&
      copyResume.name === 'Original X Remix' &&
      copyResume.basedOn === originalX.id,
  )
  await dr.cancelDraft()
  expectThrow(
    () => dr.beginDraft({ base: originalX.id, as_new: 'yes' as any }),
    /Invalid as_new/,
  )
  expectThrow(
    () => dr.beginDraft({ base: originalX.id, as_new: 'yes' as any }),
    /Invalid as_new/,
  )

  // 6. Draft backup persists editingId/editingStatus.
  await reset()
  dr.beginDraft({ as_new: true })
  const backupTarget = await dr.saveDraft({ name: 'Backup Target' })
  await th.flushThemePersistence()
  await th.setTheme('relay')
  dr.beginDraft({ base: backupTarget.id })
  await th.flushThemePersistence()
  const persistedBackup = await th.readDraftBackup()
  check(
    'draft backup roundtrips editingId/editingStatus',
    persistedBackup?.id === backupTarget.id &&
      persistedBackup?.editingId === backupTarget.id &&
      persistedBackup?.editingStatus === 'saved',
  )
  await dr.cancelDraft()
  await th.flushThemePersistence()

  // 7. loadTheme folding of an in-place backup never clobbers the target theme.
  store = await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#111111' } })
  const crashTarget = await dr.saveDraft({ name: 'Crash Target' })
  await th.flushThemePersistence()
  const crashBackup: ThemeDraftSession = {
    id: crashTarget.id,
    name: 'Crash Edit',
    appearance: 'dark',
    basedOn: crashTarget.theme.basedOn,
    editingId: crashTarget.id,
    editingStatus: 'saved',
    colors: { accent: '#ABCDEF' },
    shapes: { radiusCard: 22 },
    fonts: { body: 'inter', mono: 'jetbrains-mono', scale: 1 },
    wallpaper: { kind: 'none' },
    icons: { pack: 'lucide' },
    revision: 2,
    history: [],
    cursor: 0,
    previousActiveId: crashTarget.id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  store.map.set(th.themeStorageKeys.draftBackup, JSON.stringify(crashBackup))
  store.map.set(th.themeStorageKeys.active, crashTarget.id)
  await th.loadTheme()
  await th.flushThemePersistence()
  const targetAfterBoot = th.userThemesAtom.get().find((t) => t.id === crashTarget.id)!
  const crashDraft = th.listDraftThemes().find((t) => t.colors.accent === '#ABCDEF')
  check(
    'loadTheme folds in-place backup into a new draft without overwriting target',
    targetAfterBoot.status === 'saved' &&
      targetAfterBoot.name === 'Crash Target' &&
      targetAfterBoot.colors.accent === '#111111' &&
      !!crashDraft &&
      crashDraft.id !== crashTarget.id &&
      crashDraft.colors.accent === '#ABCDEF' &&
      th.listDraftThemes().length === 1 &&
      !store.map.has(th.themeStorageKeys.draftBackup),
  )

  // deleteUserTheme restores mocheme when active.
  store = await reset()
  dr.beginDraft({ as_new: true })
  const toDelete = await dr.saveDraft({ name: 'Delete Me' })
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
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#123456' } })
  await th.setTheme('relay')
  await th.flushThemePersistence()
  const stashedDrafts = th.listDraftThemes()
  check(
    'setTheme persists open new draft to library as draft then applies selected theme',
    stashedDrafts.length === 1 &&
      stashedDrafts[0].id !== undefined &&
      th.themeId.get() === 'relay' &&
      th.C.accent === rr.colors.accent &&
      th.draftSessionAtom.get() === null &&
      !store.map.has(th.themeStorageKeys.draftBackup),
  )

  // setTheme stashes an in-place draft back to the edited theme (no duplicate).
  store = await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({ base_rev: 1, colors: { accent: '#222222' } })
  const stashTarget = await dr.saveDraft({ name: 'Stash Target' })
  await th.flushThemePersistence()
  const stashVersion = stashTarget.theme.version ?? 1
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#333333' } })
  await th.setTheme('relay')
  await th.flushThemePersistence()
  const stashedTarget = th.userThemesAtom.get().find((t) => t.id === stashTarget.id)!
  const stashCopy = th.listDraftThemes().find((t) => t.colors.accent === '#333333')
  check(
    'setTheme stashes an in-place saved edit as a new draft copy and leaves the target untouched',
    th.themeId.get() === 'relay' &&
      th.C.accent === rr.colors.accent &&
      th.userThemesAtom.get().length === 2 &&
      th.listSavedThemes().length === 1 &&
      th.listDraftThemes().length === 1 &&
      stashedTarget.id === stashTarget.id &&
      stashedTarget.status === 'saved' &&
      stashedTarget.name === 'Stash Target' &&
      stashedTarget.colors.accent === '#222222' &&
      stashedTarget.version === stashVersion &&
      !!stashCopy &&
      stashCopy.id !== stashTarget.id &&
      stashCopy.name === 'Stash Target (unsaved edits)' &&
      stashCopy.status === 'draft' &&
      !store.map.has(th.themeStorageKeys.draftBackup),
  )
  store = await reset()
  dr.beginDraft({ as_new: true })
  const stashPub = await dr.publishDraft({ name: 'Stash Pub' })
  await th.flushThemePersistence()
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#444444' } })
  await th.setTheme('relay')
  await th.flushThemePersistence()
  const stashedPub = th.userThemesAtom.get().find((t) => t.id === stashPub.id)!
  const pubCopy = th.listDraftThemes().find((t) => t.colors.accent === '#444444')
  check(
    'setTheme stashes an in-place published edit as a draft copy and leaves the published theme untouched',
    stashedPub.status === 'published' &&
      stashedPub.colors.accent !== '#444444' &&
      th.listPublishedThemes().filter((t) => t.id === stashPub.id).length === 1 &&
      th.listSavedThemes().length === 0 &&
      !!pubCopy &&
      pubCopy.id !== stashPub.id &&
      pubCopy.status === 'draft',
  )
  store = await reset()
  dr.beginDraft({ as_new: true })
  const stashDraft = await dr.saveDraftAsDraft({ name: 'Stash Draft' })
  await th.flushThemePersistence()
  const stashDraftResumed = dr.resumeTheme(stashDraft.id)
  check('stash precondition: resumed draft edits in place', stashDraftResumed.editingId === stashDraft.id)
  dr.patchDraft({ base_rev: 1, colors: { accent: '#555555' } })
  await th.setTheme('relay')
  await th.flushThemePersistence()
  const stashedDraft = th.listDraftThemes().find((t) => t.id === stashDraft.id)!
  const draftCopy = th.listDraftThemes().find((t) => t.colors.accent === '#555555')
  check(
    'setTheme stashes an in-place draft edit as a second draft copy and leaves the original draft untouched',
    stashedDraft.status === 'draft' &&
      stashedDraft.colors.accent !== '#555555' &&
      !!draftCopy &&
      draftCopy.id !== stashDraft.id &&
      draftCopy.status === 'draft' &&
      th.listDraftThemes().length === 2 &&
      th.listSavedThemes().length === 0,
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
    fonts: { body: 'inter', mono: 'jetbrains-mono', scale: 1 },
    wallpaper: { kind: 'none' },
    icons: { pack: 'lucide' },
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
  check(
    'contrastReport checks real surfaces (cards, inputs, bubbles, accents)',
    ['text/bg', 'text/bgCard', 'text/inputBg', 'userText/userBubble', 'accent/onAccent', 'accent/bg', 'green/bgCard'].every((label) => lowReport.pairs.some((p) => p.label === label)),
  )

  // ── RPC handler payloads ─────────────────────────────────────────────────
  await reset()
  const stateRes = await rpc('theme_get_state')
  const stateOut = parseOk(stateRes, 'theme_get_state')
  check(
    'theme_get_state works with no draft and includes guide + token vocabulary + extras',
    stateOut.state.active.id === 'mocheme' &&
      stateOut.state.active.status === 'published' &&
      stateOut.state.active.builtin === true &&
      stateOut.state.active.overridden === false &&
      stateOut.state.active.fonts.body === 'inter' &&
      stateOut.state.active.fonts.mono === 'jetbrains-mono' &&
      stateOut.state.active.fonts.scale === 1 &&
      stateOut.state.active.wallpaper.kind === 'none' &&
      stateOut.state.active.icons.pack === 'lucide' &&
      stateOut.state.draft === null &&
      stateOut.state.extras.fonts.body === 'inter' &&
      stateOut.state.extras.wallpaper.kind === 'none' &&
      stateOut.state.extras.icons.pack === 'lucide' &&
      Array.isArray(stateOut.state.assetWarnings) &&
      stateOut.state.assetWarnings.length === 0 &&
      stateOut.state.guide.colors.length === 42 &&
      stateOut.state.guide.shapes.length === 11 &&
      !!stateOut.state.guide.shapeLimits.tileSize &&
      !stateOut.state.guide.shapeLimits.fontScale &&
      /theme_get_state/.test(stateOut.state.guide.workflow) &&
      /theme_create/.test(stateOut.state.guide.workflow) &&
      /theme_edit/.test(stateOut.state.guide.workflow) &&
      /theme_commit/.test(stateOut.state.guide.workflow) &&
      /theme_apply/.test(stateOut.state.guide.workflow) &&
      /theme_delete/.test(stateOut.state.guide.workflow) &&
      /theme_reset/.test(stateOut.state.guide.workflow) &&
      /theme_suggest/.test(stateOut.state.guide.workflow) &&
      /theme_critique/.test(stateOut.state.guide.workflow) &&
      /theme_preview/.test(stateOut.state.guide.workflow) &&
      Array.isArray(stateOut.state.guide.styles) &&
      stateOut.state.guide.styles.some((p: any) => p.id === 'cozy') &&
      stateOut.state.guide.seeds.includes('accent') &&
      !!stateOut.state.guide.nudge &&
      !/cannot be edited in place/.test(stateOut.state.guide.intro) &&
      stateOut.state.guide.fonts.bundled.includes('lora') &&
      stateOut.state.guide.fonts.bundled.includes('fira-code') &&
      stateOut.state.guide.wallpapers.presets.includes('aurora') &&
      stateOut.state.guide.wallpapers.presets.includes('paper') &&
      stateOut.state.guide.workspace.guest.fonts === '/workspace/moch-theme/fonts/' &&
      stateOut.state.guide.workspace.guest.images === '/workspace/moch-theme/images/' &&
      stateOut.state.guide.workspace.guest.icons === '/workspace/moch-theme/icons/<packName>/' &&
      stateOut.state.guide.tools.includes('theme_reset') &&
      stateOut.state.guide.tools.length === 22 &&
      stateOut.state.themes.published.some((t: any) => t.id === 'relay' && t.builtin === true && t.overridden === false && t.appearance === 'dark') &&
      stateOut.state.themes.published.some((t: any) => t.id === 'daylight' && t.appearance === 'light') &&
      stateOut.state.contrast.pairs.length === 14,
  )

  const beginRes = await rpc('theme_begin', { name: 'Agent Theme', as_new: true })
  const beginOut = parseOk(beginRes, 'theme_begin')
  check(
    'theme_begin as_new creates draft state applied live (no editing target) with extras',
    beginOut.resumed === false &&
      beginOut.editing === null &&
      beginOut.state.draft.editing === null &&
      beginOut.state.draft.name === 'Agent Theme' &&
      beginOut.state.draft.revision === 1 &&
      beginOut.state.draft.canUndo === false &&
      beginOut.state.draft.canRedo === false &&
      Object.keys(beginOut.state.draft.colors).length === 46 &&
      Object.keys(beginOut.state.draft.shapes).length === 19 &&
      beginOut.state.draft.fonts.body === 'inter' &&
      beginOut.state.draft.fonts.mono === 'jetbrains-mono' &&
      beginOut.state.draft.wallpaper.kind === 'none' &&
      beginOut.state.draft.icons.pack === 'lucide' &&
      beginOut.message.includes('builtin "Mocheme"'),
  )
  parseOk(await rpc('theme_patch', { base_rev: 1, colors: { accent: '#ABCDEF' } }), 'theme_patch before stash')
  const beginAgain = parseOk(await rpc('theme_begin', {}), 'theme_begin again')
  check(
    'second theme_begin stashes the open draft and starts a new one',
    beginAgain.resumed === false &&
      beginAgain.stashed === true &&
      beginAgain.state.draft.id !== beginOut.state.draft.id &&
      beginAgain.state.draft.revision === 1 &&
      (await th.flushThemePersistence(), th.listDraftThemes().some((t) => t.name === 'Agent Theme (unsaved edits)')),
  )

  const patchOut = parseOk(await rpc('theme_patch', { base_rev: 1, colors: { accent: '#00FF00' }, shapes: { radiusCard: 30 } }), 'theme_patch')
  check(
    'theme_patch response includes changed diff, warnings, contrast, revision, resolved tokens',
    patchOut.revision === 2 &&
      patchOut.changed.colors.accent.from === '#F79236' &&
      patchOut.changed.colors.accent.to === '#00FF00' &&
      patchOut.changed.colors.accentSoft?.to === 'rgba(0,255,0,0.12)' &&
      patchOut.changed.shapes.radiusCard.to === 30 &&
      Array.isArray(patchOut.warnings) &&
      patchOut.contrast.pairs.length === 14 &&
      patchOut.draft.colors.accent === '#00FF00' &&
      patchOut.draft.shapes.radiusCard === 30 &&
      th.C.accent === '#00FF00',
  )

  const conflictRes = await rpc('theme_patch', { base_rev: 1, colors: { bg: '#000000' } })
  check(
    'theme_patch conflict returns is_error text with Revision conflict + current revision',
    conflictRes.is_error === true && conflictRes.text.includes('Revision conflict') && conflictRes.text.includes('2') && th.C.bg === '#0C0A18',
  )

  const validateOut = parseOk(await rpc('theme_validate'), 'theme_validate')
  check('theme_validate returns contrast + warnings without erroring', validateOut.valid === true && validateOut.target === 'draft' && validateOut.contrast.pairs.length === 14 && validateOut.valid === (validateOut.warnings.length === 0) && Array.isArray(validateOut.warnings))
  const validateCandidate = parseOk(await rpc('theme_validate', { colors: { bg: '#666666', text: '#777777' } }), 'theme_validate candidate')
  check('theme_validate candidate reports low-contrast warnings without applying', validateCandidate.warnings.some((w: string) => w.includes('text/bg')) && th.C.bg === '#0C0A18')

  const undoOut = parseOk(await rpc('theme_undo'), 'theme_undo')
  check('theme_undo RPC restores state', undoOut.draft.revision === 3 && undoOut.draft.canRedo === true && undoOut.draft.colors.accent === '#F79236')
  const redoOut = parseOk(await rpc('theme_redo'), 'theme_redo')
  check('theme_redo RPC reapplies state', redoOut.draft.revision === 4 && redoOut.draft.colors.accent === '#00FF00' && redoOut.draft.canRedo === false)

  const saveDraftOut = parseOk(await rpc('theme_save_draft', { name: 'Agent Draft' }), 'theme_save_draft')
  check(
    'theme_save_draft restores previous active and closes draft',
    saveDraftOut.updated === false &&
      saveDraftOut.theme.status === 'draft' &&
      saveDraftOut.state.draft === null &&
      saveDraftOut.state.active.id === 'mocheme' &&
      th.themeId.get() === 'mocheme',
  )
  const listOut = parseOk(await rpc('theme_list'), 'theme_list')
  check(
    'theme_list returns published/saved/drafts summaries',
    Array.isArray(listOut.published) &&
      listOut.published.some((t: any) => t.id === 'mocheme') &&
      listOut.drafts.some((t: any) => t.id === saveDraftOut.id),
  )

  const resumeOut = parseOk(await rpc('theme_resume', { id: saveDraftOut.id }), 'theme_resume')
  check(
    'theme_resume on saved draft edits in place keeping the library entry',
    resumeOut.id === saveDraftOut.id &&
      resumeOut.message.includes('Editing theme') &&
      resumeOut.message.includes('in place') &&
      resumeOut.editing?.id === saveDraftOut.id &&
      resumeOut.editing?.status === 'draft' &&
      resumeOut.editing?.in_place === true &&
      resumeOut.state.draft?.name === 'Agent Draft' &&
      resumeOut.state.draft?.editing?.id === saveDraftOut.id &&
      resumeOut.state.themes.drafts.some((t: any) => t.id === saveDraftOut.id),
  )
  const saveOut = parseOk(await rpc('theme_save', { name: 'Agent Saved' }), 'theme_save')
  check(
    'theme_save promotes resumed draft in place (same id, updated=true, active)',
    saveOut.id === saveDraftOut.id &&
      saveOut.updated === true &&
      saveOut.theme.status === 'saved' &&
      saveOut.state.active.id === 'mocheme' &&
      saveOut.state.draft === null &&
      saveOut.state.themes.saved.filter((t: any) => t.id === saveOut.id).length === 1 &&
      !saveOut.state.themes.drafts.some((t: any) => t.id === saveOut.id),
  )

  await th.setTheme(saveOut.id)
  await rpc('theme_edit', { id: saveOut.id })
  await rpc('theme_patch', { base_rev: 1, colors: { accent: '#FF0088' } })
  const publishOut = parseOk(await rpc('theme_publish', { name: 'Agent Published' }), 'theme_publish')
  check(
    'theme_publish updates in-place theme same id and appears in published list once',
    publishOut.id === saveOut.id &&
      publishOut.updated === true &&
      publishOut.exported.status === 'published' &&
      publishOut.theme.status === 'published' &&
      publishOut.state.themes.published.filter((t: any) => t.id === publishOut.id).length === 1 &&
      publishOut.state.themes.saved.every((t: any) => t.id !== publishOut.id) &&
      publishOut.state.active.id === publishOut.id,
  )

  await rpc('theme_edit', { id: publishOut.id })
  await rpc('theme_patch', { base_rev: 1, colors: { bg: '#222222' } })
  const cancelOut = parseOk(await rpc('theme_cancel'), 'theme_cancel')
  check(
    'theme_cancel restores previous active',
    cancelOut.restoredId === publishOut.id &&
      cancelOut.state.draft === null &&
      cancelOut.state.active.id === publishOut.id &&
      th.C.bg !== '#222222',
  )

  // ── RPC in-place editing flows ───────────────────────────────────────────
  await reset()
  const rpcBeginNew = parseOk(await rpc('theme_begin', { name: 'RPC Base', as_new: true }), 'rpc theme_begin new')
  check(
    'rpc theme_begin as_new builtin draft has editing=null',
    rpcBeginNew.state.draft.editing === null &&
      rpcBeginNew.editing === null &&
      rpcBeginNew.message.includes('copied from builtin'),
  )
  parseOk(await rpc('theme_patch', { base_rev: 1, colors: { accent: '#112233' } }), 'rpc base patch')
  const rpcSavedNew = parseOk(await rpc('theme_save'), 'rpc save base')
  const rpcBaseId = rpcSavedNew.id
  check(
    'rpc theme_save new draft returns updated=false',
    rpcSavedNew.updated === false && rpcSavedNew.theme.status === 'saved',
  )

  const rpcBeginInPlace = parseOk(await rpc('theme_edit', { id: rpcBaseId }), 'rpc theme_edit saved in place')
  check(
    'rpc theme_edit with saved id edits in place: message, editing state, same id',
    rpcBeginInPlace.resumed === false &&
      rpcBeginInPlace.message.includes('Editing theme') &&
      rpcBeginInPlace.message.includes('in place') &&
      rpcBeginInPlace.message.includes(rpcBaseId) &&
      rpcBeginInPlace.editing?.id === rpcBaseId &&
      rpcBeginInPlace.editing?.in_place === true &&
      rpcBeginInPlace.editing?.status === 'saved' &&
      rpcBeginInPlace.state.draft.id === rpcBaseId &&
      rpcBeginInPlace.state.draft.name === 'RPC Base' &&
      rpcBeginInPlace.state.draft.editing?.id === rpcBaseId &&
      rpcBeginInPlace.state.draft.editing?.in_place === true,
  )
  const rpcPatchInPlace = parseOk(
    await rpc('theme_patch', { base_rev: 1, colors: { accent: '#445566' } }),
    'rpc in-place patch',
  )
  check(
    'rpc theme_patch shows editing target',
    rpcPatchInPlace.draft.editing?.id === rpcBaseId && rpcPatchInPlace.editing?.id === rpcBaseId,
  )
  const rpcSaveInPlace = parseOk(await rpc('theme_save', {}), 'rpc theme_save in place')
  check(
    'rpc theme_save on in-place draft returns same id and updated=true',
    rpcSaveInPlace.id === rpcBaseId &&
      rpcSaveInPlace.updated === true &&
      rpcSaveInPlace.theme.status === 'saved' &&
      rpcSaveInPlace.theme.colors.accent === '#445566' &&
      rpcSaveInPlace.state.draft === null &&
      rpcSaveInPlace.state.active.id === rpcBaseId &&
      rpcSaveInPlace.state.themes.saved.filter((t: any) => t.id === rpcBaseId).length === 1,
  )

  const rpcResumeSaved = parseOk(await rpc('theme_resume', { id: rpcBaseId }), 'rpc theme_resume saved in place')
  check(
    'rpc theme_resume saved edits in place',
    rpcResumeSaved.id === rpcBaseId &&
      rpcResumeSaved.message.includes('Editing theme') &&
      rpcResumeSaved.editing?.id === rpcBaseId &&
      rpcResumeSaved.editing?.status === 'saved' &&
      rpcResumeSaved.state.draft.editing?.in_place === true,
  )
  parseOk(await rpc('theme_cancel'), 'rpc cancel saved resume')

  const rpcBeginPublish = parseOk(await rpc('theme_edit', { id: rpcBaseId }), 'rpc theme_edit active saved in place')
  check(
    'rpc theme_edit with saved id edits active saved theme in place',
    rpcBeginPublish.state.draft.editing?.id === rpcBaseId && rpcBeginPublish.message.includes('in place'),
  )
  parseOk(await rpc('theme_patch', { base_rev: 1, colors: { accent: '#667788' } }), 'rpc publish prep patch')
  const rpcPublishInPlace = parseOk(await rpc('theme_publish', {}), 'rpc theme_publish in place')
  check(
    'rpc theme_publish on in-place theme updates same id/status published',
    rpcPublishInPlace.id === rpcBaseId &&
      rpcPublishInPlace.updated === true &&
      rpcPublishInPlace.theme.status === 'published' &&
      rpcPublishInPlace.exported.id === rpcBaseId &&
      rpcPublishInPlace.state.themes.published.filter((t: any) => t.id === rpcBaseId).length === 1 &&
      rpcPublishInPlace.state.themes.saved.every((t: any) => t.id !== rpcBaseId),
  )
  const rpcResumePub = parseOk(await rpc('theme_resume', { id: rpcBaseId }), 'rpc theme_resume published in place')
  check(
    'rpc theme_resume published edits in place with published status',
    rpcResumePub.id === rpcBaseId &&
      rpcResumePub.editing?.id === rpcBaseId &&
      rpcResumePub.editing?.status === 'published' &&
      rpcResumePub.state.draft.editing?.in_place === true,
  )
  parseOk(await rpc('theme_cancel'), 'rpc cancel published resume')

  const rpcCopyBegin = parseOk(await rpc('theme_begin', { base: rpcBaseId, as_new: true }), 'rpc theme_begin as_new')
  check(
    'rpc theme_begin as_new creates a new draft copy with editing=null',
    rpcCopyBegin.editing === null &&
      rpcCopyBegin.state.draft.editing === null &&
      rpcCopyBegin.id !== rpcBaseId &&
      rpcCopyBegin.state.draft.name === 'RPC Base Remix' &&
      rpcCopyBegin.message.includes('copied from'),
  )
  parseOk(await rpc('theme_patch', { base_rev: 1, colors: { accent: '#8899AA' } }), 'rpc copy patch')
  const rpcCopySaved = parseOk(await rpc('theme_save', { name: 'RPC Copy' }), 'rpc copy save')
  check(
    'rpc saving as_new copy creates a new id leaving original untouched',
    rpcCopySaved.id !== rpcBaseId &&
      rpcCopySaved.updated === false &&
      rpcCopySaved.state.themes.published.some((t: any) => t.id === rpcBaseId) &&
      rpcCopySaved.state.themes.saved.filter((t: any) => t.id === rpcCopySaved.id).length === 1,
  )
  const rpcCopyResume = parseOk(
    await rpc('theme_resume', { id: rpcBaseId, as_new: true }),
    'rpc theme_resume as_new',
  )
  check(
    'rpc theme_resume as_new creates copy draft with editing=null',
    rpcCopyResume.editing === null &&
      rpcCopyResume.state.draft.editing === null &&
      rpcCopyResume.id !== rpcBaseId &&
      rpcCopyResume.state.draft.name === 'RPC Base Remix',
  )
  parseOk(await rpc('theme_cancel'), 'rpc cancel as_new')

  await th.setTheme('relay')
  const rpcBuiltinBegin = parseOk(await rpc('theme_edit', { id: 'daylight' }), 'rpc theme_edit builtin')
  check(
    'rpc theme_edit builtin edits in place with override notice',
    rpcBuiltinBegin.resumed === false &&
      rpcBuiltinBegin.editing?.id === 'daylight' &&
      rpcBuiltinBegin.editing?.status === 'published' &&
      rpcBuiltinBegin.editing?.in_place === true &&
      rpcBuiltinBegin.editing?.builtin === true &&
      rpcBuiltinBegin.state.draft.id === 'daylight' &&
      rpcBuiltinBegin.state.draft.name === 'Daylight' &&
      rpcBuiltinBegin.state.draft.editing?.id === 'daylight' &&
      rpcBuiltinBegin.state.draft.editing?.in_place === true &&
      rpcBuiltinBegin.state.draft.appearance === 'light' &&
      rpcBuiltinBegin.message.includes('Editing theme') &&
      rpcBuiltinBegin.message.includes('in place') &&
      rpcBuiltinBegin.message.includes('builtin') &&
      rpcBuiltinBegin.message.includes('theme_reset'),
  )
  parseOk(await rpc('theme_cancel'), 'rpc cancel builtin')
  const rpcBadAsNew = await rpc('theme_begin', { as_new: 'yes' })
  check(
    'rpc theme_begin rejects non-boolean as_new',
    rpcBadAsNew.is_error === true && rpcBadAsNew.text.includes('Invalid as_new'),
  )
  const rpcBadResumeAsNew = await rpc('theme_resume', { id: rpcBaseId, as_new: 1 })
  check(
    'rpc theme_resume rejects non-boolean as_new',
    rpcBadResumeAsNew.is_error === true && rpcBadResumeAsNew.text.includes('Invalid as_new'),
  )

  // Error paths with no draft and no committed history.
  th._clearCommitHistoryForTests()
  for (const tool of ['theme_patch', 'theme_undo', 'theme_redo', 'theme_save', 'theme_save_draft', 'theme_publish', 'theme_cancel']) {
    const err = await rpc(tool, {})
    check(`${tool} without a draft returns helpful error`, err.is_error === true && err.text.includes('No theme draft is open') && err.text.includes('theme_begin'), err.text)
  }
  await rpc('theme_begin', {})
  const badColor = await rpc('theme_patch', { base_rev: 1, colors: { accent: 'nope' } })
  check('theme_patch invalid color returns descriptive error', badColor.is_error === true && badColor.text.includes('accent') && badColor.text.includes('#RGB'))
  const badToken = await rpc('theme_patch', { base_rev: 1, colors: { nope: '#fff' } })
  check('theme_patch unknown token returns error naming valid tokens', badToken.is_error === true && badToken.text.includes('Unknown color token "nope"') && badToken.text.includes('accent'))
  const badShape = await rpc('theme_patch', { base_rev: 1, shapes: { assistantCard: 'yes' } })
  check('theme_patch invalid shape returns descriptive error', badShape.is_error === true && badShape.text.includes('assistantCard') && badShape.text.includes('boolean'))
  await rpc('theme_cancel')
  const badResume = await rpc('theme_resume', { id: 'does-not-exist' })
  check('theme_resume unknown id returns error', badResume.is_error === true && badResume.text.includes('Unknown theme'))
  const missingResume = await rpc('theme_resume', {})
  check('theme_resume missing id returns error', missingResume.is_error === true && missingResume.text.includes('"id"'))

  const unknownTool = await rpc('theme_bogus')
  check('unknown tool returns error listing available tools', unknownTool.is_error === true && unknownTool.text.includes('Available tools') && unknownTool.text.includes('theme_get_state') && unknownTool.text.includes('theme_list') && unknownTool.text.includes('theme_reset'))
  const malformed = await ag.handleThemeRpcPayload('{not json')
  check('malformed payload returns is_error without throwing', malformed.is_error === true && malformed.text.includes('Invalid theme request JSON'))
  const notObj = await ag.handleThemeRpcPayload('[]')
  check('non-object payload returns is_error', notObj.is_error === true && notObj.text.includes('Invalid theme request'))
  const noTool = await ag.handleThemeRpcPayload('{}')
  check('missing tool returns is_error', noTool.is_error === true && noTool.text.includes('"tool"'))

  // ── Expanded extras: fonts/wallpaper/icons live draft + persistence ──────
  store = await reset()
  const tRef = th.T
  const wallRef = th.T.wallpaper
  const dExtras = dr.beginDraft({ as_new: true })
  check(
    'new draft starts with default extras',
    dExtras.fonts.body === 'inter' &&
      dExtras.fonts.mono === 'jetbrains-mono' &&
      dExtras.fonts.scale === 1 &&
      dExtras.wallpaper.kind === 'none' &&
      dExtras.icons.pack === 'lucide',
  )
  const patchedExtras = dr.patchDraft({
    base_rev: 1,
    fonts: { body: 'lora', mono: 'fira-code', scale: 1.1 },
    wallpaper: { kind: 'preset', preset: 'ocean' },
    icons: { pack: 'ionicons' },
  })
  check(
    'patchDraft applies fonts/wallpaper/icons live: T mutates in place, S.mochiIcons syncs, FF restyled',
    th.T === tRef &&
      th.T.wallpaper === wallRef &&
      tRef.fonts.body === 'lora' &&
      tRef.fonts.mono === 'fira-code' &&
      tRef.fonts.scale === 1.1 &&
      tRef.wallpaper.kind === 'preset' &&
      tRef.wallpaper.preset === 'ocean' &&
      tRef.wallpaper.shade === 0.35 &&
      tRef.wallpaper.opacity === 1 &&
      tRef.icons.pack === 'ionicons' &&
      th.S.mochiIcons === false &&
      th.FF.regular === 'Lora_400Regular' &&
      th.FF.medium === 'Lora_500Medium' &&
      th.FF.semibold === 'Lora_600SemiBold' &&
      th.FF.bold === 'Lora_700Bold' &&
      th.FF.mono === 'FiraCode_400Regular' &&
      th.FF.monoMedium === 'FiraCode_500Medium' &&
      patchedExtras.session.fonts.body === 'lora' &&
      patchedExtras.session.wallpaper.kind === 'preset' &&
      patchedExtras.session.icons.pack === 'ionicons',
  )
  const clearedWallpaper = dr.patchDraft({
    base_rev: 2,
    wallpaper: { kind: 'none' },
    icons: { pack: 'lucide' },
  })
  check(
    'patchDraft wallpaper kind none clears + icons pack lucide syncs',
    th.T.wallpaper.kind === 'none' &&
      th.T.icons.pack === 'lucide' &&
      th.S.mochiIcons === true &&
      clearedWallpaper.session.revision === 3,
  )
  const undoExtras1 = dr.undoDraft()
  check(
    'undoDraft restores fonts/wallpaper/icons snapshot live',
    undoExtras1.cursor === 1 &&
      th.T.wallpaper.kind === 'preset' &&
      th.T.wallpaper.preset === 'ocean' &&
      th.T.fonts.body === 'lora' &&
      th.T.fonts.scale === 1.1 &&
      th.T.icons.pack === 'ionicons' &&
      th.S.mochiIcons === false &&
      th.FF.regular === 'Lora_400Regular' &&
      th.FF.mono === 'FiraCode_400Regular',
  )
  const undoExtras2 = dr.undoDraft()
  check(
    'undoDraft back to initial snapshot restores default extras + FF',
    undoExtras2.cursor === 0 &&
      th.T.wallpaper.kind === 'none' &&
      th.T.fonts.body === 'inter' &&
      th.T.fonts.scale === 1 &&
      th.T.icons.pack === 'lucide' &&
      th.S.mochiIcons === true &&
      th.FF.regular === 'Inter_400Regular' &&
      th.FF.mono === 'JetBrainsMono_400Regular',
  )
  const redoExtras1 = dr.redoDraft()
  check(
    'redoDraft restores extras snapshot live',
    redoExtras1.cursor === 1 &&
      th.T.fonts.body === 'lora' &&
      th.T.fonts.scale === 1.1 &&
      th.T.wallpaper.kind === 'preset' &&
      th.T.wallpaper.preset === 'ocean' &&
      th.T.icons.pack === 'ionicons' &&
      th.FF.regular === 'Lora_400Regular',
  )
  const redoExtras2 = dr.redoDraft()
  check(
    'redoDraft restores cleared wallpaper snapshot',
    redoExtras2.cursor === 2 &&
      th.T.wallpaper.kind === 'none' &&
      th.T.icons.pack === 'lucide' &&
      th.S.mochiIcons === true,
  )
  await dr.cancelDraft()
  await th.flushThemePersistence()

  store = await reset()
  dr.beginDraft({ as_new: true })
  dr.patchDraft({
    base_rev: 1,
    colors: { accent: '#44AA88' },
    fonts: { body: 'space-grotesk', mono: 'fira-code', scale: 0.9 },
    wallpaper: { kind: 'image', source: 'custom:images/bg.png', shade: 0.5, opacity: 0.8 },
    icons: { pack: 'custom:icons/MyPack' },
  })
  const extrasSaved = await dr.saveDraft({ name: 'Extras Saved' })
  await th.flushThemePersistence()
  const persistedLib = JSON.parse(store.map.get(th.themeStorageKeys.library) ?? '[]').find(
    (t: ThemeDefinition) => t.id === extrasSaved.id,
  )
  check(
    'saveDraft persists fonts/wallpaper/icons full extras on saved theme',
    extrasSaved.theme.fonts?.body === 'space-grotesk' &&
      extrasSaved.theme.fonts?.mono === 'fira-code' &&
      extrasSaved.theme.fonts?.scale === 0.9 &&
      extrasSaved.theme.wallpaper?.kind === 'image' &&
      extrasSaved.theme.wallpaper.source === 'custom:images/bg.png' &&
      extrasSaved.theme.wallpaper.shade === 0.5 &&
      extrasSaved.theme.wallpaper.opacity === 0.8 &&
      extrasSaved.theme.icons?.pack === 'custom:icons/MyPack' &&
      persistedLib?.fonts?.body === 'space-grotesk' &&
      persistedLib?.wallpaper?.source === 'custom:images/bg.png' &&
      persistedLib?.icons?.pack === 'custom:icons/MyPack',
  )
  // Simulate a fresh boot reading the same storage.
  th.userThemesAtom.set([])
  th.themeId.set('mocheme')
  th.applyResolvedTheme(th.resolveTheme(th.BUILTIN_THEMES.find((t) => t.id === 'mocheme')!))
  await th.flushThemeExtras()
  await th.loadTheme()
  await th.flushThemeExtras()
  check(
    'loadTheme restores active extras + FF + custom icon warning',
    th.themeId.get() === extrasSaved.id &&
      th.T.fonts.body === 'space-grotesk' &&
      th.T.fonts.mono === 'fira-code' &&
      th.T.fonts.scale === 0.9 &&
      th.T.wallpaper.kind === 'image' &&
      th.T.wallpaper.source === 'custom:images/bg.png' &&
      th.T.wallpaper.shade === 0.5 &&
      th.T.wallpaper.opacity === 0.8 &&
      th.T.icons.pack === 'custom:icons/MyPack' &&
      th.S.mochiIcons === true &&
      th.FF.regular === 'SpaceGrotesk_400Regular' &&
      th.FF.mono === 'FiraCode_400Regular' &&
      th.S.mochiIcons === true &&
      th.assetWarnings.some((w) => w.includes('custom:icons/MyPack')),
  )

  // Custom font fallback + deterministic alias + workspace dirs.
  const customFontDef = th.resolveTheme({
    schemaVersion: 1,
    id: 'custom-font',
    name: 'Custom Font',
    appearance: 'dark',
    status: 'draft',
    colors: {},
    fonts: { body: 'custom:fonts/MyBody.ttf', mono: 'custom:fonts/MyMono.otf' },
  })
  th.applyResolvedTheme(customFontDef)
  check(
    'custom font refs fall back to Inter/JetBrains before loading',
    th.T.fonts.body === 'custom:fonts/MyBody.ttf' &&
      th.T.fonts.mono === 'custom:fonts/MyMono.otf' &&
      th.FF.regular === 'Inter_400Regular' &&
      th.FF.bold === 'Inter_700Bold' &&
      th.FF.mono === 'JetBrainsMono_400Regular' &&
      th.FF.monoMedium === 'JetBrainsMono_500Medium',
  )
  await th.flushThemeExtras()
  check(
    'syncThemeExtras records custom font warnings in Node without crashing',
    th.assetWarnings.some((w) => w.includes('custom:fonts/MyBody.ttf')) &&
      th.assetWarnings.some((w) => w.includes('custom:fonts/MyMono.otf')),
  )
  th._markCustomFontLoadedForTests('custom:fonts/MyBody.ttf')
  th.applyThemeFonts(th.T.fonts)
  const customAlias = th.customFontAlias('custom:fonts/MyBody.ttf')
  check(
    'loaded custom font alias maps all body weights deterministically',
    customAlias.startsWith('MochCustom_') &&
      th.isCustomFontLoaded('custom:fonts/MyBody.ttf') &&
      th.FF.regular === customAlias &&
      th.FF.medium === customAlias &&
      th.FF.semibold === customAlias &&
      th.FF.bold === customAlias &&
      th.FF.mono === 'JetBrainsMono_400Regular' &&
      th.FF.monoMedium === 'JetBrainsMono_500Medium',
  )
  const wsDirs = th.themeWorkspaceDirs()
  check(
    'themeWorkspaceDirs exposes host workspace asset subdirs with fallbacks',
    wsDirs.workspace.endsWith('.hermes/workspace') &&
      wsDirs.assets === `${wsDirs.workspace}/moch-theme` &&
      wsDirs.fonts === `${wsDirs.assets}/fonts` &&
      wsDirs.images === `${wsDirs.assets}/images` &&
      wsDirs.icons === `${wsDirs.assets}/icons`,
  )
  await th.flushThemeExtras()
  await th.flushThemePersistence()

  // ── Builtin in-place overrides + reset ───────────────────────────────────
  store = await reset()
  const daylightResolved = th.resolveTheme(th.BUILTIN_THEMES.find((t) => t.id === 'daylight')!)
  await th.setTheme('daylight')
  await th.flushThemePersistence()
  const overrideSession = dr.beginDraft()
  check(
    'beginDraft on active daylight edits builtin in place',
    overrideSession.id === 'daylight' &&
      overrideSession.name === 'Daylight' &&
      overrideSession.editingId === 'daylight' &&
      overrideSession.editingStatus === 'published' &&
      overrideSession.basedOn === undefined &&
      th.themeId.get() === 'daylight',
  )
  const overridePatch = dr.patchDraft({
    base_rev: 1,
    colors: { accent: '#0055FF' },
    shapes: { radiusCard: 20 },
    fonts: { body: 'lora' },
    wallpaper: { kind: 'preset', preset: 'paper' },
    icons: { pack: 'ionicons' },
  })
  check(
    'builtin draft patch previews extras live',
    overridePatch.session.editingId === 'daylight' &&
      th.C.accent === '#0055FF' &&
      th.S.radiusCard === 20 &&
      th.T.fonts.body === 'lora' &&
      th.T.wallpaper.kind === 'preset' &&
      th.T.wallpaper.preset === 'paper' &&
      th.T.icons.pack === 'ionicons' &&
      th.S.mochiIcons === false &&
      th.FF.regular === 'Lora_400Regular' &&
      !th.isThemeOverridden('daylight'),
  )
  const overrideSaved = await dr.saveDraft()
  await th.flushThemePersistence()
  check(
    'saveDraft on builtin stores published override under same id (builtin/overridden)',
    overrideSaved.id === 'daylight' &&
      overrideSaved.updated === true &&
      overrideSaved.theme.status === 'published' &&
      overrideSaved.theme.builtin === true &&
      overrideSaved.theme.overridden === true &&
      overrideSaved.theme.colors.accent === '#0055FF' &&
      overrideSaved.theme.shapes?.radiusCard === 20 &&
      overrideSaved.theme.fonts?.body === 'lora' &&
      overrideSaved.theme.wallpaper?.kind === 'preset' &&
      overrideSaved.theme.wallpaper.preset === 'paper' &&
      overrideSaved.theme.icons?.pack === 'ionicons' &&
      overrideSaved.theme.version === (daylightResolved.definition.version ?? 1) + 1 &&
      th.isThemeOverridden('daylight') &&
      th.themeId.get() === 'daylight' &&
      th.C.accent === '#0055FF' &&
      th.listPublishedThemes().filter((t) => t.id === 'daylight').length === 1 &&
      th.listPublishedThemes().find((t) => t.id === 'daylight')?.colors.accent === '#0055FF' &&
      th.getThemeById('daylight')?.definition.colors.accent === '#0055FF' &&
      th.userThemesAtom.get().filter((t) => t.id === 'daylight').length === 1 &&
      th.userThemesAtom.get().find((t) => t.id === 'daylight')?.builtin === true,
  )
  th.userThemesAtom.set([])
  await th.loadUserThemes()
  const reloadedOverride = th.userThemesAtom.get().find((t) => t.id === 'daylight')
  check(
    'loadUserThemes allows stored builtin overrides and preserves flags',
    !!reloadedOverride &&
      reloadedOverride.builtin === true &&
      reloadedOverride.overridden === true &&
      reloadedOverride.id === 'daylight' &&
      reloadedOverride.colors.accent === '#0055FF' &&
      th.isThemeOverridden('daylight'),
  )
  const resetResult = th.resetTheme('daylight')
  await th.flushThemePersistence()
  check(
    'resetTheme removes override and restores shipped daylight live (palette/shapes/extras)',
    resetResult.id === 'daylight' &&
      resetResult.restored.id === 'daylight' &&
      resetResult.restored.builtin === true &&
      resetResult.restored.colors.accent === daylightResolved.colors.accent &&
      resetResult.restored.shapes?.radiusCard === daylightResolved.shapes.radiusCard &&
      resetResult.restored.fonts?.body === 'inter' &&
      resetResult.restored.wallpaper?.kind === 'none' &&
      resetResult.restored.icons?.pack === 'lucide' &&
      !th.isThemeOverridden('daylight') &&
      !th.userThemesAtom.get().some((t) => t.id === 'daylight') &&
      !JSON.parse(store.map.get(th.themeStorageKeys.library) ?? '[]').some(
        (t: ThemeDefinition) => t.id === 'daylight',
      ) &&
      th.listPublishedThemes().filter((t) => t.id === 'daylight').length === 1 &&
      th.listPublishedThemes().find((t) => t.id === 'daylight')?.colors.accent === daylightResolved.colors.accent &&
      th.getThemeById('daylight')?.definition.colors.accent === daylightResolved.colors.accent &&
      th.themeId.get() === 'daylight' &&
      th.C.accent === daylightResolved.colors.accent &&
      th.S.radiusCard === daylightResolved.shapes.radiusCard &&
      th.T.fonts.body === 'inter' &&
      th.T.wallpaper.kind === 'none' &&
      th.T.icons.pack === 'lucide' &&
      th.S.mochiIcons === true &&
      th.FF.regular === 'Inter_400Regular' &&
      store.map.get(th.themeStorageKeys.active) === 'daylight',
  )
  dr.beginDraft()
  dr.patchDraft({ base_rev: 1, colors: { accent: '#003366' } })
  const overrideTwo = await dr.saveDraft()
  check(
    'precondition: builtin override saved again',
    overrideTwo.id === 'daylight' && th.isThemeOverridden('daylight'),
  )
  dr.deleteUserTheme('daylight')
  await th.flushThemePersistence()
  check(
    'deleteUserTheme on builtin override behaves like resetTheme (stays active daylight)',
    !th.isThemeOverridden('daylight') &&
      th.listPublishedThemes().find((t) => t.id === 'daylight')?.colors.accent === daylightResolved.colors.accent &&
      th.themeId.get() === 'daylight' &&
      th.C.accent === daylightResolved.colors.accent &&
      th.T.wallpaper.kind === 'none' &&
      !th.userThemesAtom.get().some((t) => t.id === 'daylight'),
  )
  const builtinCopy = dr.beginDraft({ base: 'daylight', as_new: true })
  check(
    'as_new copy of builtin creates new id/Remix and leaves builtin un-overridden',
    builtinCopy.editingId === undefined &&
      builtinCopy.id !== 'daylight' &&
      builtinCopy.name === 'Daylight Remix' &&
      builtinCopy.basedOn === 'daylight' &&
      builtinCopy.fonts.body === 'inter' &&
      builtinCopy.wallpaper.kind === 'none' &&
      !th.isThemeOverridden('daylight'),
  )
  await dr.cancelDraft()
  expectThrow(() => th.resetTheme('custom-nope'), /only builtin theme ids/)
  store = await reset()
  await th.setTheme('daylight')
  dr.beginDraft()
  dr.patchDraft({
    base_rev: 1,
    colors: { accent: '#004488' },
    wallpaper: { kind: 'preset', preset: 'forest' },
  })
  await th.setTheme('relay')
  await th.flushThemePersistence()
  const stashedOverride = th.userThemesAtom.get().find((t) => t.id === 'daylight')
  const stashedBuiltinCopy = th.listDraftThemes().find((t) => t.colors.accent === '#004488')
  check(
    'setTheme stashes an in-place builtin edit as a draft copy and leaves the builtin untouched',
    th.themeId.get() === 'relay' &&
      !stashedOverride &&
      !th.isThemeOverridden('daylight') &&
      !!stashedBuiltinCopy &&
      stashedBuiltinCopy.id !== 'daylight' &&
      stashedBuiltinCopy.status === 'draft' &&
      stashedBuiltinCopy.name === 'Daylight (unsaved edits)' &&
      stashedBuiltinCopy.colors.accent === '#004488' &&
      stashedBuiltinCopy.wallpaper?.kind === 'preset' &&
      stashedBuiltinCopy.wallpaper.preset === 'forest' &&
      th.listPublishedThemes().filter((t) => t.id === 'daylight').length === 1,
  )

  // ── RPC expanded extras + theme_reset ────────────────────────────────────
  await reset()
  const rpcExtrasBegin = parseOk(
    await rpc('theme_begin', { name: 'Extras RPC', as_new: true }),
    'rpc extras begin',
  )
  const rpcExtrasPatch = parseOk(
    await rpc('theme_patch', {
      base_rev: 1,
      fonts: { body: 'lora', mono: 'fira-code', scale: 1.1 },
      wallpaper: { kind: 'preset', preset: 'aurora' },
      icons: { pack: 'ionicons' },
    }),
    'rpc extras patch',
  )
  check(
    'rpc theme_patch applies fonts/wallpaper/icons live + reports state/diff',
    rpcExtrasBegin.state.draft.fonts.body === 'inter' &&
      rpcExtrasPatch.revision === 2 &&
      rpcExtrasPatch.draft.fonts.body === 'lora' &&
      rpcExtrasPatch.draft.fonts.mono === 'fira-code' &&
      rpcExtrasPatch.draft.fonts.scale === 1.1 &&
      rpcExtrasPatch.draft.wallpaper.kind === 'preset' &&
      rpcExtrasPatch.draft.wallpaper.preset === 'aurora' &&
      rpcExtrasPatch.draft.wallpaper.shade === 0.35 &&
      rpcExtrasPatch.draft.wallpaper.opacity === 1 &&
      rpcExtrasPatch.draft.icons.pack === 'ionicons' &&
      rpcExtrasPatch.draft.fonts.body === 'lora' &&
      rpcExtrasBegin.state.active.fonts.body === 'inter' &&
      rpcExtrasPatch.changed.fonts?.body?.to === 'lora' &&
      rpcExtrasPatch.changed.wallpaper?.to?.preset === 'aurora' &&
      rpcExtrasPatch.changed.icons?.pack?.to === 'ionicons' &&
      th.T.fonts.body === 'lora' &&
      th.T.wallpaper.kind === 'preset' &&
      th.T.wallpaper.preset === 'aurora' &&
      th.T.icons.pack === 'ionicons' &&
      th.S.mochiIcons === false &&
      th.FF.regular === 'Lora_400Regular',
  )
  const badFontRpc = await rpc('theme_patch', { base_rev: 2, fonts: { body: 'comic-sans' } })
  check(
    'theme_patch invalid font returns descriptive error',
    badFontRpc.is_error === true && badFontRpc.text.includes('Invalid font family for "body"'),
  )
  const badWallpaperRpc = await rpc('theme_patch', {
    base_rev: 2,
    wallpaper: { kind: 'preset', preset: 'nope' },
  })
  check(
    'theme_patch invalid wallpaper returns descriptive error',
    badWallpaperRpc.is_error === true && badWallpaperRpc.text.includes('Invalid wallpaper preset'),
  )
  const badIconsRpc = await rpc('theme_patch', {
    base_rev: 2,
    icons: { pack: 'custom:icons/../evil' },
  })
  check(
    'theme_patch invalid icon pack returns descriptive error',
    badIconsRpc.is_error === true && badIconsRpc.text.includes('Invalid icon pack'),
  )
  check(
    'invalid extras patches leave live tokens + revision untouched',
    th.T.fonts.body === 'lora' &&
      th.T.wallpaper.kind === 'preset' &&
      th.T.wallpaper.preset === 'aurora' &&
      th.T.icons.pack === 'ionicons' &&
      th.draftSessionAtom.get()?.revision === 2,
  )
  const validateExtras = parseOk(
    await rpc('theme_validate', {
      fonts: { body: 'space-grotesk' },
      wallpaper: { kind: 'image', source: 'custom:images/bg.jpg', shade: 0.5, opacity: 0.8 },
      icons: { pack: 'custom:icons/Alpha' },
    }),
    'rpc theme_validate extras',
  )
  check(
    'theme_validate candidate accepts fonts/wallpaper/icons without applying',
    validateExtras.valid === true &&
      validateExtras.fonts.body === 'space-grotesk' &&
      validateExtras.wallpaper.kind === 'image' &&
      validateExtras.wallpaper.source === 'custom:images/bg.jpg' &&
      validateExtras.wallpaper.shade === 0.5 &&
      validateExtras.wallpaper.opacity === 0.8 &&
      validateExtras.icons.pack === 'custom:icons/Alpha' &&
      th.T.fonts.body === 'lora' &&
      th.T.wallpaper.kind === 'preset' &&
      th.T.wallpaper.preset === 'aurora' &&
      th.T.icons.pack === 'ionicons',
  )
  parseOk(await rpc('theme_cancel'), 'rpc extras cancel')

  await reset()
  await th.setTheme('daylight')
  await th.flushThemePersistence()
  const rpcOverrideBegin = parseOk(await rpc('theme_edit', { id: 'daylight' }), 'rpc override begin')
  const rpcOverridePatch = parseOk(
    await rpc('theme_patch', {
      base_rev: 1,
      colors: { accent: '#0055FF' },
      fonts: { body: 'lora' },
      wallpaper: { kind: 'preset', preset: 'paper' },
    }),
    'rpc override patch',
  )
  const rpcOverrideSave = parseOk(await rpc('theme_save', {}), 'rpc override save')
  check(
    'rpc theme_save on builtin edit returns updated=true override + overridden state',
    rpcOverrideBegin.editing?.id === 'daylight' &&
      rpcOverrideBegin.editing?.in_place === true &&
      rpcOverridePatch.draft.wallpaper.preset === 'paper' &&
      rpcOverrideSave.id === 'daylight' &&
      rpcOverrideSave.updated === true &&
      rpcOverrideSave.theme.status === 'published' &&
      rpcOverrideSave.theme.builtin === true &&
      rpcOverrideSave.theme.overridden === true &&
      rpcOverrideSave.state.active.id === 'daylight' &&
      rpcOverrideSave.state.active.builtin === true &&
      rpcOverrideSave.state.active.overridden === true &&
      rpcOverrideSave.state.active.fonts.body === 'lora' &&
      rpcOverrideSave.state.active.wallpaper.preset === 'paper' &&
      rpcOverrideSave.state.themes.published.filter((t: any) => t.id === 'daylight').length === 1 &&
      rpcOverrideSave.state.themes.published.find((t: any) => t.id === 'daylight')?.overridden === true &&
      rpcOverrideSave.state.themes.published.find((t: any) => t.id === 'daylight')?.hasWallpaper === true &&
      rpcOverrideSave.state.draft === null &&
      th.isThemeOverridden('daylight') &&
      th.themeId.get() === 'daylight',
  )
  const rpcListOverride = parseOk(await rpc('theme_list'), 'rpc list override')
  check(
    'theme_list marks builtin override overridden + hasWallpaper',
    rpcListOverride.published.filter((t: any) => t.id === 'daylight').length === 1 &&
      rpcListOverride.published.find((t: any) => t.id === 'daylight')?.overridden === true &&
      rpcListOverride.published.find((t: any) => t.id === 'daylight')?.hasWallpaper === true,
  )
  const rpcReset = parseOk(await rpc('theme_reset', { id: 'daylight' }), 'rpc theme_reset')
  await th.flushThemePersistence()
  check(
    'rpc theme_reset restores shipped builtin, removes override, state/list updated',
    rpcReset.id === 'daylight' &&
      rpcReset.restored.id === 'daylight' &&
      rpcReset.restored.colors.accent === daylightResolved.colors.accent &&
      rpcReset.restored.fonts?.body === 'inter' &&
      rpcReset.restored.wallpaper?.kind === 'none' &&
      rpcReset.state.active.id === 'daylight' &&
      rpcReset.state.active.overridden === false &&
      rpcReset.state.active.fonts.body === 'inter' &&
      rpcReset.state.active.wallpaper.kind === 'none' &&
      rpcReset.state.active.icons.pack === 'lucide' &&
      rpcReset.state.extras.fonts.body === 'inter' &&
      rpcReset.state.themes.published.filter((t: any) => t.id === 'daylight').length === 1 &&
      rpcReset.state.themes.published.find((t: any) => t.id === 'daylight')?.overridden === false &&
      !th.isThemeOverridden('daylight') &&
      th.themeId.get() === 'daylight' &&
      th.C.accent === daylightResolved.colors.accent &&
      th.T.fonts.body === 'inter' &&
      th.T.wallpaper.kind === 'none' &&
      th.FF.regular === 'Inter_400Regular',
  )
  const resetMissing = await rpc('theme_reset', {})
  check(
    'theme_reset missing id returns error',
    resetMissing.is_error === true && resetMissing.text.includes('"id"'),
  )
  const resetUnknown = await rpc('theme_reset', { id: 'does-not-exist' })
  check(
    'theme_reset non-builtin id returns helpful error',
    resetUnknown.is_error === true && resetUnknown.text.includes('only builtin theme ids'),
  )


  // Expanded contrast surfaces + catastrophic-patch guard.
  expectThrow(() => th.validateThemePatch({ colors: { accentSoft: '#FFFFFF' } }), /translucent/)
  expectThrow(() => th.validateThemePatch({ colors: { scrim: '#000000' } }), /translucent/)
  // Transparent/translucent readable tokens must be rejected (contrast-safety bypass P1).
  expectThrow(() => th.validateThemePatch({ colors: { text: 'transparent' } }), /must be opaque/)
  expectThrow(() => th.validateThemePatch({ colors: { bg: 'rgba(0,0,0,0.3)' } }), /must be opaque/)
  expectThrow(() => th.validateThemePatch({ colors: { bgCard: 'transparent' } }), /must be opaque/)
  expectThrow(() => th.validateThemePatch({ colors: { userText: 'rgba(255,255,255,0.5)' } }), /must be opaque/)
  expectThrow(() => th.validateThemePatch({ colors: { userBubble: 'transparent' } }), /must be opaque/)
  // Intentional alpha tokens (required soft/scrim + optional border/line/tint/bubble) keep accepting rgba/transparent.
  const alphaPatch = th.validateThemePatch({
    colors: {
      scrim: 'rgba(0,0,0,0.2)',
      accentSoft: 'rgba(247,146,54,0.12)',
      border: 'rgba(248,239,229,0.08)',
      borderStrong: 'transparent',
      accentLine: 'rgba(247,146,54,0.5)',
      thinkBorder: 'transparent',
      btnTint: 'rgba(248,239,229,0.06)',
      assistantBubble: 'transparent',
      amberBorder: 'rgba(245,165,36,0.35)',
      terminalHairline: 'rgba(127,199,154,0.14)',
    },
  })
  check(
    'intentional alpha/soft/scrim/border tokens accept rgba and transparent',
    alphaPatch.colors.scrim === 'rgba(0,0,0,0.2)' &&
      alphaPatch.colors.assistantBubble === 'transparent' &&
      alphaPatch.colors.borderStrong === 'transparent' &&
      alphaPatch.colors.accentLine === 'rgba(247,146,54,0.5)',
  )
  const softTransparent = th.validateThemePatch({ colors: { accentSoft: 'transparent', scrim: 'transparent' } })
  check(
    'soft/scrim tokens accept explicit transparent alongside translucent rgba',
    softTransparent.colors.accentSoft === 'transparent' && softTransparent.colors.scrim === 'transparent',
  )
  const rebasedLight = th.resolveTheme({
    schemaVersion: 1,
    id: 'rebased-light',
    name: 'Rebased Light',
    appearance: 'light',
    status: 'draft',
    basedOn: 'relay',
    colors: { accent: '#0055FF' },
  })
  check(
    'light appearance re-bases away from a dark basedOn theme',
    rebasedLight.colors.bg === th.resolveTheme(th.BUILTIN_THEMES.find((t) => t.id === 'daylight')!).colors.bg &&
      rebasedLight.colors.text !== th.resolveTheme(th.BUILTIN_THEMES.find((t) => t.id === 'relay')!).colors.text,
  )
  const derivedBubbleInk = th.resolveTheme({
    schemaVersion: 1,
    id: 'bubble-ink',
    name: 'Bubble Ink',
    appearance: 'dark',
    status: 'draft',
    colors: { bg: '#000000', userBubble: '#FFFFFF' },
  })
  check(
    'userText derives dark ink on a light user bubble',
    derivedBubbleInk.colors.userText !== '#F7F5FC' &&
      th.contrastReport(derivedBubbleInk).pairs.find((p) => p.label === 'userText/userBubble')!.aa === true,
  )
  await reset()
  dr.beginDraft({ as_new: true })
  const beforeBad = th.draftSessionAtom.get()!
  expectThrow(
    () => dr.patchDraft({ base_rev: beforeBad.revision, colors: { text: '#FFFFFF', bg: '#FFFFFF' } }),
    /Refusing to apply this change/,
  )
  check(
    'catastrophic white-on-white patch is rejected before live tokens change',
    th.draftSessionAtom.get()?.revision === beforeBad.revision && th.C.bg !== '#FFFFFF',
  )
  const beforeTransparent = th.draftSessionAtom.get()!
  expectThrow(
    () => dr.patchDraft({ base_rev: beforeTransparent.revision, colors: { text: 'transparent' } }),
    /must be opaque|Refusing to apply|transparen/i,
  )
  check(
    'transparent text patch is rejected before live tokens or revision change',
    th.draftSessionAtom.get()?.revision === beforeTransparent.revision &&
      th.C.text !== 'transparent' &&
      th.C.bg !== 'transparent',
  )
  expectThrow(
    () => dr.patchDraft({ base_rev: beforeTransparent.revision, colors: { bg: 'rgba(0,0,0,0.3)' } }),
    /must be opaque|Refusing to apply|transparen/i,
  )
  check(
    'translucent bg patch is rejected and the live opaque bg is untouched',
    th.draftSessionAtom.get()?.revision === beforeTransparent.revision && !th.C.bg.includes('rgba'),
  )
  await dr.cancelDraft()

  // ── Design layer: styles, nudges, critique, preview ──────────────────────
  await reset()
  const suggestOut = parseOk(await rpc('theme_suggest', { prompt: 'cozy warm reading' }), 'theme_suggest')
  check(
    'theme_suggest returns curated styles without applying anything',
    suggestOut.suggestions?.[0]?.id === 'cozy' &&
      suggestOut.suggestions[0].swatches.accent &&
      th.draftSessionAtom.get() === null &&
      th.themeId.get() === 'mocheme',
  )
  const styleCreate = parseOk(await rpc('theme_create', { name: 'Cozy Test', style: 'cozy' }), 'theme_create style')
  check(
    'theme_create(style) applies the preset seeds/shapes/fonts/wallpaper live',
    styleCreate.editing === null &&
      styleCreate.state.draft.colors.bg === '#1B1410' &&
      styleCreate.state.draft.fonts.body === 'lora' &&
      styleCreate.state.draft.wallpaper.kind === 'preset' &&
      styleCreate.state.draft.wallpaper.preset === 'aurora' &&
      styleCreate.state.draft.icons.pack === 'lucide' &&
      th.T.fonts.body === 'lora',
  )
  const nudgeOut = parseOk(
    await rpc('theme_patch', { base_rev: styleCreate.state.draft.revision, nudge: { lighter: 2, warmer: 1 } }),
    'theme_patch nudge',
  )
  check(
    'theme_patch nudge applies a perceptual adjustment and bumps revision',
    nudgeOut.revision === styleCreate.state.draft.revision + 1 &&
      nudgeOut.changed.colors.bg?.to &&
      nudgeOut.changed.colors.accent?.to &&
      th.draftSessionAtom.get()?.revision === nudgeOut.revision,
  )
  const critiqueOut = parseOk(await rpc('theme_critique'), 'theme_critique')
  check(
    'theme_critique scores the draft without changing it',
    typeof critiqueOut.score === 'number' &&
      Array.isArray(critiqueOut.issues) &&
      critiqueOut.contrast.pairs.length === 14 &&
      th.draftSessionAtom.get()?.revision === nudgeOut.revision,
  )
  const previewOut = parseOk(await rpc('theme_preview'), 'theme_preview')
  check(
    'theme_preview returns swatches and mock surfaces without changing the draft',
    previewOut.swatches.bg &&
      previewOut.mock.userBubble &&
      previewOut.fonts.body === 'lora' &&
      th.draftSessionAtom.get()?.revision === nudgeOut.revision,
  )
  const badStyle = await rpc('theme_create', { style: 'nope' })
  check('unknown style returns a helpful error', badStyle.is_error === true && badStyle.text.includes('Unknown style'))
  const badNudge = await rpc('theme_patch', { nudge: { lighter: 99 } })
  check('out-of-range nudge is clamped or reported without crashing', badNudge.is_error === false || badNudge.text.includes('nudge'))
  parseOk(await rpc('theme_cancel'), 'cancel design draft')

  // ── Light style presets carry appearance through create/patch (P1) ───────
  await reset()
  const minimalCreate = parseOk(
    await rpc('theme_create', { name: 'Minimal Style', style: 'minimal' }),
    'theme_create minimal',
  )
  check(
    'theme_create(style:minimal) sets draft appearance light with light seeds',
    minimalCreate.state.draft.appearance === 'light' &&
      minimalCreate.state.draft.colors.bg === '#F7F5F0' &&
      minimalCreate.state.draft.colors.text === '#17181A' &&
      th.themeAppearance.get() === 'light',
    `appearance=${minimalCreate.state.draft.appearance}`,
  )
  parseOk(await rpc('theme_cancel'), 'cancel minimal')

  const editorialCreate = parseOk(
    await rpc('theme_create', { name: 'Editorial Style', style: 'editorial' }),
    'theme_create editorial',
  )
  check(
    'theme_create(style:editorial) sets draft appearance light',
    editorialCreate.state.draft.appearance === 'light' &&
      editorialCreate.state.draft.colors.bg === '#FBF7EF',
    `appearance=${editorialCreate.state.draft.appearance}`,
  )
  // Explicit caller appearance overrides the preset on create.
  const overrideCreate = parseOk(
    await rpc('theme_create', { name: 'Minimal Forced Dark', style: 'minimal', appearance: 'dark' }),
    'theme_create minimal explicit dark',
  )
  check(
    'explicit appearance overrides the light preset on create',
    overrideCreate.state.draft.appearance === 'dark' &&
      overrideCreate.state.draft.colors.bg === '#F7F5F0',
    `appearance=${overrideCreate.state.draft.appearance}`,
  )
  parseOk(await rpc('theme_cancel'), 'cancel override create')

  // theme_patch(style) updates appearance on an open draft; explicit appearance wins.
  await reset()
  const darkStart = parseOk(
    await rpc('theme_create', { name: 'Dark Start', style: 'cozy' }),
    'theme_create cozy dark',
  )
  check('precondition: cozy preset starts dark', darkStart.state.draft.appearance === 'dark')
  const patchMinimal = parseOk(
    await rpc('theme_patch', { base_rev: darkStart.state.draft.revision, style: 'minimal' }),
    'theme_patch style minimal',
  )
  check(
    'theme_patch(style:minimal) switches draft appearance to light and applies light colors',
    patchMinimal.draft.appearance === 'light' &&
      patchMinimal.draft.colors.bg === '#F7F5F0' &&
      th.themeAppearance.get() === 'light',
    `appearance=${patchMinimal.draft.appearance}`,
  )
  const patchExplicit = parseOk(
    await rpc('theme_patch', {
      base_rev: patchMinimal.revision,
      style: 'minimal',
      appearance: 'dark',
    }),
    'theme_patch minimal explicit dark',
  )
  check(
    'explicit appearance overrides the preset on patch',
    patchExplicit.draft.appearance === 'dark',
    `appearance=${patchExplicit.draft.appearance}`,
  )
  parseOk(await rpc('theme_cancel'), 'cancel patch style')

  // ── Intent tools: apply, duplicate, delete, commit ───────────────────────
  await reset()
  const intentCreate = parseOk(await rpc('theme_create', { name: 'Intent Theme' }), 'intent create')
  const intentPatch = parseOk(
    await rpc('theme_patch', { base_rev: 1, colors: { accent: '#AA0000' } }),
    'intent patch',
  )
  const intentCommit = parseOk(await rpc('theme_commit', { as: 'draft' }), 'intent commit draft')
  check(
    'theme_commit(as=draft) stores a draft without activating it',
    intentCommit.theme.status === 'draft' &&
      th.themeId.get() === 'mocheme' &&
      th.listDraftThemes().some((t) => t.id === intentCommit.id),
  )
  const dupOut = parseOk(await rpc('theme_duplicate', { id: intentCommit.id, name: 'Intent Copy' }), 'theme_duplicate')
  check(
    'theme_duplicate copies a theme to a new saved id',
    dupOut.id !== intentCommit.id &&
      dupOut.theme.name === 'Intent Copy' &&
      th.listSavedThemes().some((t) => t.id === dupOut.id),
  )
  const applyOut = parseOk(await rpc('theme_apply', { id: dupOut.id }), 'theme_apply')
  check(
    'theme_apply switches the active theme without a draft',
    applyOut.active === dupOut.id &&
      th.themeId.get() === dupOut.id &&
      th.draftSessionAtom.get() === null,
  )
  const delOut = parseOk(await rpc('theme_delete', { id: dupOut.id }), 'theme_delete')
  check(
    'theme_delete removes a user theme and falls back safely when active',
    delOut.deleted === true &&
      !th.listSavedThemes().some((t) => t.id === dupOut.id) &&
      th.themeId.get() === 'mocheme',
  )

  // Publish button path for saved/draft user themes.
  await reset()
  await rpc('theme_create', { name: 'Publish Me' })
  await rpc('theme_patch', { base_rev: 1, colors: { accent: '#123456' } })
  const pubDraft = await rpc('theme_commit', { as: 'draft' })
  const pubDraftOut = parseOk(pubDraft, 'publish seed draft')
  const publishedUser = await dr.publishTheme(pubDraftOut.id)
  check(
    'publishTheme promotes a saved/draft user theme in place',
    publishedUser.id === pubDraftOut.id &&
      publishedUser.theme.status === 'published' &&
      th.listPublishedThemes().some((t) => t.id === pubDraftOut.id) &&
      !th.listDraftThemes().some((t) => t.id === pubDraftOut.id),
  )

  // Native bridge listener + fake emitter/module.
  await reset()
  const fakeBridge = makeFakeBridge()
  const fakeEmitter = makeFakeEmitter()
  ag._useThemeAgentForTests(fakeBridge.module, fakeEmitter.emitter)
  ag.initThemeAgentBridge()
  ag.initThemeAgentBridge()
  check('bridge listener arms exactly once', fakeEmitter.listenerCount('mochThemeRpc') === 1)
  fakeEmitter.emit('mochThemeRpc', { id: 'r1', payload: JSON.stringify({ tool: 'theme_get_state', args: {} }) })
  await new Promise((r) => setTimeout(r, 0))
  check('listener replies through ThemeBridge.reply with success envelope', fakeBridge.replies.length === 1 && fakeBridge.replies[0].id === 'r1')
  const replyEnv = JSON.parse(fakeBridge.replies[0].responseJson)
  check('reply envelope is {text, is_error:false} with JSON state text', replyEnv.is_error === false && JSON.parse(replyEnv.text).state.guide.colors.length === 42)

  fakeEmitter.emit('mochThemeRpc', { id: 'r2', payload: '{bad json' })
  await new Promise((r) => setTimeout(r, 0))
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
  await new Promise((r) => setTimeout(r, 0))
  check('listener never throws on bad events and replies errors', !threw && fakeBridge.replies.length === 3 && JSON.parse(fakeBridge.replies[2].responseJson).is_error === true)

  // ── Raw color literal sweep ──────────────────────────────────────────────
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const walkFiles = (dir: string, out: string[] = []): string[] => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.name === 'dist') continue
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) walkFiles(p, out)
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(p)
    }
    return out
  }
  const excludedFiles = new Set([
    path.join(root, 'src/lib/theme.ts'),
    path.join(root, 'src/components/mochi/mochiStates.gen.ts'),
  ])
  const scanned = [...walkFiles(path.join(root, 'app')), ...walkFiles(path.join(root, 'src'))].filter(
    (file) =>
      !excludedFiles.has(file) &&
      !file.includes(`${path.sep}src${path.sep}lib${path.sep}i18n${path.sep}`),
  )
  const rawHits: string[] = []
  const rawColorRe = /['"](?:#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\))['"]/g
  for (const file of scanned) {
    const text = fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    const rel = path.relative(root, file)
    for (const match of text.matchAll(rawColorRe)) rawHits.push(`${rel}: ${match[0]}`)
  }
  check(
    'no raw color literals remain outside theme.ts / generated / i18n',
    rawHits.length === 0,
    rawHits.slice(0, 6).join(' | '),
  )

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((e) => {
  console.error('test-theme crashed:', e)
  process.exit(1)
})
