/**
 * Unit tests for Slice S4 (Mochi Secret Menu & Flavor Themes):
 *   1. Multilingual thank-you / praise matching (EN, AR, FR, ZH + emojis)
 *      with Unicode-safe boundaries (bare Arabic `شكرا` must match).
 *   2. 3× head-pat bow combo pure tracker (`recordPatCombo`) + `mochi-wink`
 *      and `mochi-excited` registry presence.
 *   3. Zero-haptics regression guard on `Mascot.tsx` and `MochiTheaterModal.tsx`.
 *   4. WCAG AA contrast (>= 4.5:1) for ALL themes (`mocheme`, `relay`, `matcha`,
 *      `sakura`, `espresso`, `cream`). The base matrix covers `text`/`bg`,
 *      `text`/`bgCard`, `onAccent`/`accent`, `userText`/`userBubble`,
 *      `accentText`/`bg`, and `accentText`/`bgCard`. A semantic-status matrix
 *      covers the banner/status pairs that prompted the Cream P1: `amber` on
 *      `amberSoft` composited over `bg`, `red` on `redSoft` over `bg`, `green`
 *      on `greenTint` over `bg`, `greenSoft` on `greenTint` over `bg`, plus the
 *      same status inks directly on `bg`. Translucent rgba washes are alpha-
 *      composited over the theme canvas before measuring. Also verifies the
 *      reactive status-bar style helper maps Cream (light canvas) to dark
 *      icons and every dark theme to light icons, plus `applyTheme` mutation.
 *
 * Run: npm run test:mochi-delight  (or npx tsx scripts/test-mochi-delight.ts)
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { atom } from 'nanostores'
import { MOCHI_STATES } from '../src/components/mochi/mochiStates.gen'
import {
  BUILTIN_THEMES,
  C,
  THEME_OPTIONS,
  applyTheme,
  resolveTheme,
  themeAppearance,
  themeId,
  themeVersion,
  type Palette,
} from '../src/lib/theme'

const FLAVOR_THEME_IDS = ['mocheme', 'relay', 'matcha', 'sakura', 'espresso', 'cream'] as const
type ThemeId = (typeof FLAVOR_THEME_IDS)[number]

function paletteFor(id: ThemeId): Palette {
  const def = BUILTIN_THEMES.find((t) => t.id === id)
  assert.ok(def, `missing builtin theme ${id}`)
  return resolveTheme(def).colors
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

// Minimal CommonJS module loader stub so `useMochiState.ts` can be imported in
// plain Node without pulling in React Native / AsyncStorage chat stores.
function loadUseMochiState() {
  const mod = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown
  }
  const origLoad = mod._load
  const stubs: Record<string, unknown> = {
    '../../lib/chat': {
      activeDetached: atom(false),
      activeQueue: atom([]),
      activeSession: atom('s1'),
      activeStoredId: atom('st1'),
      agentBusy: atom(false),
      chatBanner: atom(null),
      messages: atom([]),
      mochiMoment: atom(null),
      mochiSent: atom(null),
      pendingRequest: atom(null),
      sessionLoadings: atom({}),
      tools: atom([]),
    },
    '../../lib/gateway': {
      connectionState: atom('open'),
      isConnected: atom(true),
    },
    '../../lib/attention': {
      toasts: atom([]),
    },
    '../../lib/voice': {
      ttsPlaying: atom(false),
      voiceBusy: atom(null),
    },
  }
  mod._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request in stubs) return stubs[request]
    return origLoad.call(this, request, parent, isMain)
  }
  try {
    return require('../src/components/mochi/useMochiState') as typeof import('../src/components/mochi/useMochiState')
  } finally {
    mod._load = origLoad
  }
}

interface RGBA {
  r: number
  g: number
  b: number
  a: number
}

/** Parse a 6-digit `#rrggbb` hex or an `rgba(r,g,b,a)` / `rgb(...)` string. */
function parseColor(color: string): RGBA {
  const rgbaMatch = color.match(/rgba?\(\s*([^)]+)\)/)
  if (rgbaMatch) {
    const parts = rgbaMatch[1].split(',').map((x) => parseFloat(x.trim()))
    const [r, g, b, a] = parts
    return { r, g, b, a: a ?? 1 }
  }
  const clean = color.replace('#', '')
  assert.equal(clean.length, 6, `Expected 6-digit hex or rgba() color, got ${color}`)
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
    a: 1,
  }
}

/**
 * Alpha-composite `top` over `bottom` (source-over). Used to flatten a
 * translucent soft wash (e.g. `amberSoft` = 12% amber) onto the opaque canvas
 * it is painted on, so contrast is measured against what the eye actually sees.
 */
function composite(top: string, bottom: string): string {
  const f = parseColor(top)
  const b = parseColor(bottom)
  const a = f.a
  const mix = (fc: number, bc: number) => Math.round(fc * a + bc * (1 - a))
  const toHex = (v: number) => v.toString(16).padStart(2, '0')
  return `#${[mix(f.r, b.r), mix(f.g, b.g), mix(f.b, b.b)].map(toHex).join('')}`
}

function relativeLuminance(color: string): number {
  const { r, g, b } = parseColor(color)
  const channels = [r, g, b].map((v) => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

/**
 * Contrast of `fg` text/ink against `bg`. If `bg` is translucent it is first
 * composited over `backdrop` (defaults to the theme canvas `bg`); `fg` is
 * composited over the resulting background if it is itself translucent.
 */
function contrastRatio(fg: string, bg: string, backdrop?: string): number {
  let bgSolid = bg
  if (parseColor(bg).a < 1) {
    bgSolid = composite(bg, backdrop ?? '#FFFFFF')
  }
  let fgSolid = fg
  if (parseColor(fg).a < 1) {
    fgSolid = composite(fg, bgSolid)
  }
  const l1 = relativeLuminance(fgSolid)
  const l2 = relativeLuminance(bgSolid)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

let pass = 0
const check = (name: string, fn: () => void) => {
  fn()
  pass += 1
  console.log(`PASS  ${name}`)
}

const mochi = loadUseMochiState()

// 1) Multilingual praise & thank-you matching
const thankYouCases = [
  'thanks',
  'Thank you so much!',
  'thx',
  'ty',
  'shokran',
  'شكرا',
  'شكراً',
  'شكرًا جزيلاً',
  'مشكور يا موشي',
  'يعطيك العافية',
  'تسلم',
  'merci',
  'Merci beaucoup !',
  '谢谢',
  '谢谢你',
  '多谢帮忙',
  '感谢',
]

const shyCases = [
  'good job',
  'Good bot!',
  'good work',
  'nice',
  'awesome!',
  'amazing',
  'perfect',
  'love it',
  'love you',
  'ممتاز',
  'رائع!',
  'أحسنت',
  'احسنت',
  'برافو',
  'bravo',
  'super !',
  'parfait',
  'génial',
  'genial',
  'bien joué',
  "j'adore",
  '太棒了',
  '你真棒',
  '厉害',
  '太好了',
  '完美',
  '❤️',
  '😍',
  '🔥',
]

const neutralCases = [
  '',
  '   ',
  'hello world',
  'fix the bug in parser.ts',
  'thanksgiving dinner',
  'type a short note',
  'mercredi matin',
  'supermarket run',
  'bravoure',
]

check('thank-you regex matches EN/AR/FR/ZH', () => {
  for (const sample of thankYouCases) {
    assert.equal(
      mochi.THANK_YOU_RE.test(sample),
      true,
      `THANK_YOU_RE should match ${JSON.stringify(sample)}`,
    )
    assert.equal(
      mochi.matchMochiSentReaction(sample),
      'mochi-thank-you',
      `matchMochiSentReaction should return mochi-thank-you for ${JSON.stringify(sample)}`,
    )
  }
})

check('shy regex matches EN/AR/FR/ZH + emoji', () => {
  for (const sample of shyCases) {
    assert.equal(
      mochi.SHY_RE.test(sample),
      true,
      `SHY_RE should match ${JSON.stringify(sample)}`,
    )
    assert.equal(
      mochi.matchMochiSentReaction(sample),
      'mochi-shy',
      `matchMochiSentReaction should return mochi-shy for ${JSON.stringify(sample)}`,
    )
  }
})

check('thank-you beats shy when both appear', () => {
  assert.equal(mochi.matchMochiSentReaction('شكرا رائع'), 'mochi-thank-you')
  assert.equal(mochi.matchMochiSentReaction('merci bravo'), 'mochi-thank-you')
  assert.equal(mochi.matchMochiSentReaction('谢谢，太棒了'), 'mochi-thank-you')
})

check('neutral and substring words do not false-trigger', () => {
  for (const sample of neutralCases) {
    assert.equal(
      mochi.matchMochiSentReaction(sample),
      null,
      `Unexpected match for ${JSON.stringify(sample)}`,
    )
  }
})

// 2) 3× head-pat bow combo pure helper + state registry checks
check('recordPatCombo triggers strictly on 3rd pat within window', () => {
  const s1 = mochi.recordPatCombo([], 1_000)
  assert.equal(s1.triggered, false)
  assert.deepEqual(s1.timestamps, [1_000])

  const s2 = mochi.recordPatCombo(s1.timestamps, 2_500)
  assert.equal(s2.triggered, false)
  assert.deepEqual(s2.timestamps, [1_000, 2_500])

  const s3 = mochi.recordPatCombo(s2.timestamps, 4_000)
  assert.equal(s3.triggered, true)
  assert.deepEqual(s3.timestamps, [])

  // Next pat starts a fresh combo rather than firing twice.
  const s4 = mochi.recordPatCombo(s3.timestamps, 4_500)
  assert.equal(s4.triggered, false)
  assert.deepEqual(s4.timestamps, [4_500])
})

check('recordPatCombo expires stale pats and handles clock skew', () => {
  const expired = mochi.recordPatCombo([0, 500], 10_000)
  assert.equal(expired.triggered, false)
  assert.deepEqual(expired.timestamps, [10_000])

  const skewed = mochi.recordPatCombo([50_000, 1_000], 2_000)
  assert.equal(skewed.triggered, false)
  assert.deepEqual(skewed.timestamps, [1_000, 2_000])
})

check('mochi-excited and mochi-wink exist with positive loopSec', () => {
  assert.ok(MOCHI_STATES['mochi-excited'].loopSec > 0)
  assert.ok(MOCHI_STATES['mochi-wink'].loopSec > 0)
  assert.equal(mochi.PAT_DELAY_MS, 500)
  assert.equal(mochi.PAT_COMBO_COUNT, 3)
  assert.ok(mochi.PAT_COMBO_WINDOW_MS >= 3_000)
})

// 3) Zero haptics regression guard on mascot surfaces
check('Mascot and MochiTheaterModal contain zero haptics', () => {
  for (const rel of ['src/components/Mascot.tsx', 'src/components/MochiTheaterModal.tsx']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.equal(/expo-haptics|Haptics\.|Vibration\./.test(src), false, `Haptics found in ${rel}`)
  }
})

// 4) WCAG contrast >= 4.5:1 for ALL themes + live applyTheme mutation
check('THEME_OPTIONS matches the base + flavor themes with 4 hex swatches each', () => {
  assert.deepEqual(
    THEME_OPTIONS.map((o) => o.id),
    [...FLAVOR_THEME_IDS],
  )
  for (const opt of THEME_OPTIONS) {
    assert.equal(opt.swatches.length, 4, `${opt.id} should expose 4 swatches`)
    for (const hex of opt.swatches) {
      assert.match(hex, /^#[0-9a-fA-F]{6}$/, `${opt.id} swatch ${hex} must be 6-digit hex`)
    }
  }
})

// Base text/surface pairs: opaque backgrounds, measured directly.
function basePairs(p: Palette): [string, string, string, string?][] {
  return [
    ['text/bg', p.text, p.bg],
    ['text/bgCard', p.text, p.bgCard],
    ['onAccent/accent', p.onAccent, p.accent],
    ['userText/userBubble', p.userText, p.userBubble],
    ['accentText/bg', p.accentText, p.bg],
    ['accentText/bgCard', p.accentText, p.bgCard],
  ]
}

// Semantic status/banner pairs that prompted the Cream P1. Soft washes are
// translucent and are painted over the theme canvas, so the backdrop (p.bg) is
// passed through and the wash is alpha-composited before measuring. `greenSoft`
// is checked both on its own greenTint wash (automations status row) and on the
// plain canvas (connectors/terminal status text).
function semanticPairs(p: Palette): [string, string, string, string?][] {
  return [
    ['amber/amberSoft/bg', p.amber, p.amberSoft, p.bg],
    ['red/redSoft/bg', p.red, p.redSoft, p.bg],
    ['green/greenTint/bg', p.green, p.greenTint, p.bg],
    ['greenSoft/greenTint/bg', p.greenSoft, p.greenTint, p.bg],
    ['amber/bg', p.amber, p.bg],
    ['red/bg', p.red, p.bg],
    ['green/bg', p.green, p.bg],
    ['greenSoft/bg', p.greenSoft, p.bg],
  ]
}

console.log('\nWCAG contrast ratios (AA minimum 4.50:1; soft washes composited over bg):')
for (const id of FLAVOR_THEME_IDS) {
  const p = paletteFor(id)
  const allPairs = [...basePairs(p), ...semanticPairs(p)]
  const summary = allPairs
    .map(([label, fg, bg, backdrop]) => `${label}=${contrastRatio(fg, bg, backdrop).toFixed(2)}`)
    .join('  ')
  console.log(`  ${id.padEnd(9)} ${summary}`)
  check(`WCAG >= 4.5:1 for theme "${id}" (${allPairs.length} pairs)`, () => {
    for (const [label, fg, bg, backdrop] of allPairs) {
      const ratio = contrastRatio(fg, bg, backdrop)
      assert.ok(
        ratio >= 4.5,
        `Theme ${id} pair ${label} (${fg} on ${bg}${backdrop ? ` over ${backdrop}` : ''}) contrast ${ratio.toFixed(2)} < 4.5`,
      )
    }
  })
}

check('theme appearance maps light Cream to dark status icons and dark themes to light', () => {
  const cream = resolveTheme(BUILTIN_THEMES.find((t) => t.id === 'cream')!)
  assert.equal(cream.definition.appearance, 'light', 'Cream has a light canvas and needs dark status icons')
  for (const id of FLAVOR_THEME_IDS) {
    if (id === 'cream') continue
    const def = resolveTheme(BUILTIN_THEMES.find((t) => t.id === id)!)
    assert.equal(def.definition.appearance, 'dark', `Dark theme ${id} should use light status icons`)
  }
})

check('applyTheme mutates live C tokens and bumps themeVersion', () => {
  const startVer = themeVersion.get()
  for (const id of FLAVOR_THEME_IDS) {
    applyTheme(id)
    const p = paletteFor(id)
    assert.equal(themeId.get(), id)
    assert.equal(C.bg, p.bg)
    assert.equal(C.accent, p.accent)
    assert.equal(themeAppearance.get(), id === 'cream' ? 'light' : 'dark')
  }
  assert.equal(themeVersion.get(), startVer + FLAVOR_THEME_IDS.length)
  applyTheme('mocheme')
})

console.log(`\nALL ${pass} checks passed`)
