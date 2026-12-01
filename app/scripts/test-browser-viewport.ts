// Focused unit tests for the browser viewport profiles (src/lib/browserViewport.ts):
// real CSS-width presets, UA groups, the injected meta viewport (executed in a
// Node vm against a DOM stub), and persistence including explicit-choice vs
// in-flight-read races. No RN, no device — the storage backend is injected
// through the module's test seam.
//
// REVIEW FIX: `export {}` keeps script files as modules (shared global scope
// under tsconfig.scripts.json — see test-browser-relay.ts).
export {}
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import {
  BROWSER_VIEWPORT_PROFILES,
  DEFAULT_BROWSER_VIEWPORT,
  MIN_VIEWPORT_FIT_SCALE,
  browserViewportAtom,
  emulatedDeviceSize,
  getBrowserViewport,
  isBrowserViewportId,
  loadBrowserViewport,
  parseBrowserViewportId,
  selectBrowserViewport,
  viewportFitScale,
  viewportInjection,
  viewportMetaContent,
  _useBrowserViewportStorageForTests,
  type BrowserViewportId,
} from '../src/lib/browserViewport'

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

const STORAGE_KEY = 'hermes.browser.viewport.v1'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getItem: async (k: string) => map.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      map.set(k, v)
    },
  }
}

// ── Minimal DOM/MutationObserver stubs for the injected document-start JS ──
// jsdom is not a dependency here; the script only touches a handful of DOM
// surfaces, so a faithful stub is both smaller and fully deterministic.
type StubEl = {
  tagName: string
  name: string
  attrs: Record<string, string>
  getAttribute(k: string): string | null
  setAttribute(k: string, v: string): void
}

function makeEl(tag: string, onWrite: () => void): StubEl {
  const attrs: Record<string, string> = {}
  return {
    tagName: tag.toUpperCase(),
    name: '',
    attrs,
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    setAttribute: (k, v) => {
      attrs[k] = String(v)
      onWrite()
    },
  }
}

function runViewportScript(
  js: string,
  opts: { head?: boolean; content?: string | null; visualViewport?: { width: number; scale: number } } = {},
) {
  let writes = 0
  let observerCallbacks = 0
  let observed = 0
  let observerCb: (() => void) | null = null
  const listeners: Record<string, Array<(ev?: unknown) => void>> = {}
  const intervals: Array<{ cb: () => void; cleared: boolean }> = []
  const timeouts: Array<{ cb: () => void; cleared: boolean }> = []
  let activeElement: unknown = null

  const fireObserver = () => {
    observerCallbacks++
    observerCb?.()
  }
  const makeHead = () => ({
    children: [] as StubEl[],
    appendChild(el: StubEl) {
      this.children.push(el)
      // A real DOM make the appended meta findable by querySelector.
      if (el.name === 'viewport') meta = el
      fireObserver() // DOM childList mutation — the observer must see it
    },
  })
  let head: ReturnType<typeof makeHead> | null = opts.head === false ? null : makeHead()
  let meta: StubEl | null = null
  if (opts.content) {
    meta = makeEl('meta', () => { writes++ })
    meta.name = 'viewport'
    meta.setAttribute('content', opts.content) // seeded by the SITE, not the script
    head?.children.push(meta)
    writes = 0 // count only writes made by the injected script
  }

  const documentStub = {
    get head() { return head },
    get activeElement() { return activeElement },
    querySelector: (sel: string) => (sel === 'meta[name="viewport"]' ? meta : null),
    createElement: (tag: string) => makeEl(tag, () => { writes++ }),
    addEventListener: (name: string, cb: (ev?: unknown) => void) => { (listeners[name] ??= []).push(cb) },
  }
  const visualViewport = opts.visualViewport
    ? {
        width: opts.visualViewport.width,
        scale: opts.visualViewport.scale,
        addEventListener: (name: string, cb: (ev?: unknown) => void) => { (listeners[name] ??= []).push(cb) },
      }
    : undefined
  const windowStub = {
    visualViewport,
    addEventListener: (name: string, cb: (ev?: unknown) => void) => { (listeners[name] ??= []).push(cb) },
  }
  const sandbox: Record<string, unknown> = {
    document: documentStub,
    window: windowStub,
    console,
    MutationObserver: class {
      constructor(cb: () => void) { observerCb = cb }
      observe() { observed++ }
    },
    setInterval: (cb: () => void) => {
      const h = { cb, cleared: false }
      intervals.push(h)
      return h
    },
    clearInterval: (h: { cleared: boolean }) => { h.cleared = true },
    setTimeout: (cb: () => void) => {
      const h = { cb, cleared: false }
      timeouts.push(h)
      return h
    },
    clearTimeout: (h: { cleared: boolean }) => { h.cleared = true },
  }
  vm.runInNewContext(js, sandbox)
  return {
    listeners,
    intervals,
    timeouts,
    get meta() { return meta },
    get head() { return head },
    get writes() { return writes },
    get observerCallbacks() { return observerCallbacks },
    get observed() { return observed },
    setActiveElement(el: unknown) { activeElement = el },
    setVisualViewport(next: { width: number; scale: number }) {
      if (!visualViewport) return
      visualViewport.width = next.width
      visualViewport.scale = next.scale
    },
    attachHead() { head = makeHead() },
    removeMeta() { meta = null },
    rewriteContent(content: string) { meta?.setAttribute('content', content); writes-- }, // site write, not ours
    fireObserver,
    fire(name: string, ev?: unknown) { (listeners[name] ?? []).forEach((cb) => cb(ev)) },
    flushTimeouts() { timeouts.filter((t) => !t.cleared).forEach((t) => { t.cleared = true; t.cb() }) },
  }
}

async function main() {
  // ── Profile definitions ────────────────────────────────────────────────
  const ids = BROWSER_VIEWPORT_PROFILES.map((p) => p.id)
  check('mobile is the default', DEFAULT_BROWSER_VIEWPORT === 'mobile' && ids[0] === 'mobile')
  check('unique profile ids', new Set(ids).size === ids.length, ids.join(', '))
  check(
    'useful preset set: phone, tablet, wide tablet, laptop, desktop',
    ids.join(',') === 'mobile,tablet,tabletLandscape,laptop,desktop',
  )
  const dimensions = BROWSER_VIEWPORT_PROFILES.map((p) => `${p.cssWidth}x${p.cssHeight}`)
  check('profiles match the preview dimensions', dimensions.join(',') === '390x844,834x1112,1112x834,1280x800,1440x900')
  check('every id parses; junk falls back to mobile', (() => {
    return ids.every((id) => isBrowserViewportId(id) && parseBrowserViewportId(id) === id) &&
      parseBrowserViewportId('x') === 'mobile' && parseBrowserViewportId(null) === 'mobile'
  })())
  check('every profile has i18n keys and an icon', BROWSER_VIEWPORT_PROFILES.every((p) =>
    p.labelKey.startsWith('browser.viewport.') && p.descKey.startsWith('browser.viewport.') && !!p.icon,
  ))

  const mobile = getBrowserViewport('mobile')
  check('phone uses the mobile UA and exact phone dimensions', /Mobile Safari/.test(mobile.userAgent) &&
    mobile.cssWidth === 390 && mobile.cssHeight === 844)
  check('tablets use a tablet UA (Android, no Mobile token)', (() => {
    const ua = getBrowserViewport('tablet').userAgent
    return ua === getBrowserViewport('tabletLandscape').userAgent && /Android/.test(ua) && !/Mobile/.test(ua)
  })())
  check('laptop/desktop use a desktop UA', (() => {
    const ua = getBrowserViewport('laptop').userAgent
    return ua === getBrowserViewport('desktop').userAgent && /Linux x86_64/.test(ua) && !/Mobile|Android/.test(ua)
  })())

  // ── Fixed CSS viewport + fit-to-window scale ────────────────────────────
  const phoneMeta = viewportMetaContent('mobile')
  check('phone stays fluid: device-width, not a fixed preview', /^width=device-width,/.test(phoneMeta) && !/width=390/.test(phoneMeta))
  const tabletMeta = viewportMetaContent('tablet')
  check('tablet meta fixes its 834px CSS viewport', /^width=834,/.test(tabletMeta))
  check('fit meta omits an initial scale so overview mode contains the page',
    viewportMetaContent('desktop', true) === 'width=1440, minimum-scale=0.1, maximum-scale=5')
  check('actual-size meta forces a 1:1 device viewport',
    viewportMetaContent('desktop', false).startsWith('width=1440, initial-scale=1,'))
  check('zoom stays available in Phone and Actual size while Fit mode is pinned',
    phoneMeta.includes('maximum-scale=5') &&
    viewportMetaContent('tablet', false).includes('minimum-scale=0.1, maximum-scale=5') &&
    viewportMetaContent('tablet', true, 0.372).includes('minimum-scale=0.372, maximum-scale=0.372'))
  check('desktop meta fixes its 1440px CSS viewport', viewportMetaContent('desktop').startsWith('width=1440,'))

  check('fit scale uses both canvas dimensions', Math.abs(viewportFitScale(834, 1112, 360, 600) - 360 / 834) < 1e-6)
  check('fit mode never enlarges a small viewport', viewportFitScale(390, 844, 500, 900) === 1)
  check('desktop preview fits width-limited canvases', Math.abs(viewportFitScale(1440, 900, 600, 800) - 600 / 1440) < 1e-6)
  check('fit scale is bounded and invalid layouts fall back safely', viewportFitScale(1440, 900, 1, 1) === MIN_VIEWPORT_FIT_SCALE &&
    viewportFitScale(1440, 900, NaN, 400) === 1 && viewportFitScale(0, 900, 400, 500) === 1)

  // ── Emulated device frame sizing & layout deadlock guard ────────────────
  check('phone stays responsive (no emulated device box)', emulatedDeviceSize(getBrowserViewport('mobile'), { width: 380, height: 600, resting: 600 }, 10) === null)
  check('emulated device returns null before stage layout', emulatedDeviceSize(getBrowserViewport('desktop'), { width: 0, height: 0, resting: 0 }, 10) === null)
  const desktopBox = emulatedDeviceSize(getBrowserViewport('desktop'), { width: 380, height: 600, resting: 600 }, 10)
  check('desktop fits 380x600 stage with 10dp inset and 16:10 aspect ratio',
    desktopBox !== null && desktopBox.width === 360 && desktopBox.height === 225)
  const desktopKbBox = emulatedDeviceSize(getBrowserViewport('desktop'), { width: 380, height: 320, resting: 600 }, 10)
  check('desktop stays at resting size when keyboard still leaves room',
    desktopKbBox !== null && desktopKbBox.width === 360 && desktopKbBox.height === 225)
  const tabletRestingBox = emulatedDeviceSize(getBrowserViewport('tablet'), { width: 380, height: 600, resting: 600 }, 10)
  const tabletKbBox = emulatedDeviceSize(getBrowserViewport('tablet'), { width: 380, height: 320, resting: 600 }, 10)
  check('tall tablet shrinks to stay reachable when keyboard shrinks stage',
    tabletRestingBox !== null && tabletKbBox !== null &&
    tabletKbBox.width === tabletRestingBox.width && tabletKbBox.height === 320 - 10 * 2)

  const browserSrc = fs.readFileSync(path.resolve(__dirname, '../app/(tabs)/browser.tsx'), 'utf8')
  const frameIdx = browserSrc.indexOf('<View style={s.frame}>')
  const layoutIdx = browserSrc.indexOf('onLayout={onStageLayout}', frameIdx)
  const poolNullIdx = browserSrc.indexOf('{pool == null ?', frameIdx)
  check('stage layout measurement mounts before any pool == null gate',
    frameIdx !== -1 && layoutIdx > frameIdx && (poolNullIdx === -1 || layoutIdx < poolNullIdx))
  check('WebView keeps scalesPageToFit enabled across Phone and emulated presets',
    !/scalesPageToFit=\{!/.test(browserSrc) && /\bscalesPageToFit\b/.test(browserSrc))
  check('TabPage is keyed on viewportKey so pinch-zoom never leaks across presets',
    browserSrc.includes('${viewportKey}') && browserSrc.includes('syncLiveUrlsToTabs'))
  check('WebView passes textZoom=100 for emulated presets only (Phone untouched)',
    browserSrc.includes('textZoom={profileResponsive ? undefined : 100}') &&
    browserSrc.includes('...(textZoom != null ? { textZoom } : {})'))

  // ── The injected script actually runs (vm + DOM stub) ──────────────────
  const tabletJs = viewportInjection('tablet')
  const expected = viewportMetaContent('tablet')
  check('script is a page-global-free IIFE', tabletJs.startsWith('(function(){') && tabletJs.trimEnd().endsWith('})();'))

  const fresh = runViewportScript(tabletJs)
  check('document-start script creates the viewport meta in <head>', fresh.head?.children[0] === fresh.meta &&
    fresh.meta?.name === 'viewport' && fresh.meta?.getAttribute('content') === expected)
  check('observer installs exactly once (no self-loop)', fresh.observed === 1 && (() => {
    const before = fresh.writes
    for (let i = 0; i < 6; i++) fresh.fireObserver()
    return fresh.writes === before && fresh.observed === 1
  })(), `observer callbacks: ${fresh.observerCallbacks}`)
  fresh.rewriteContent('width=device-width, initial-scale=1')
  fresh.fireObserver()
  check('observer repairs a site rewrite of the meta', fresh.meta?.getAttribute('content') === expected && fresh.writes === 2)
  fresh.removeMeta()
  fresh.fire('DOMContentLoaded')
  check('DOMContentLoaded recreates a removed meta', fresh.meta !== null && fresh.head?.children.length === 2 &&
    fresh.meta?.getAttribute('content') === expected)
  fresh.fire('load')
  check('load re-applies without churning the meta', fresh.meta?.getAttribute('content') === expected && fresh.writes === 3)
  check('user zoom bounds are preserved, never disabled', !!expected && expected.includes('minimum-scale=0.1, maximum-scale=5') &&
    !/user-scalables*=s*no/.test(expected ?? ''))

  // Head may not exist at document start — the bounded retry must create it.
  const lateHead = runViewportScript(tabletJs, { head: false })
  check('missing head defers meta creation to a bounded retry', lateHead.meta === null && lateHead.intervals.length === 1 &&
    !lateHead.intervals[0].cleared)
  lateHead.attachHead()
  lateHead.intervals[0].cb()
  check('bounded retry creates the meta once head exists', lateHead.meta !== null &&
    lateHead.head?.children[0] === lateHead.meta && lateHead.meta?.getAttribute('content') === expected &&
    lateHead.intervals[0].cleared && lateHead.observed === 1)

  // The document-start retry is bounded too — no timer leaks if a page never
  // grows a <head> (e.g. a non-HTML document).
  const noHead = runViewportScript(tabletJs, { head: false })
  for (let i = 0; i <= 40; i++) noHead.intervals[0].cb()
  check('headless retry stops after a bounded number of tries', noHead.intervals.length === 1 &&
    noHead.intervals[0].cleared && noHead.meta === null)

  // A site that ships its own viewport meta gets repaired in place.
  const rewritten = runViewportScript(tabletJs, { content: 'width=device-width, initial-scale=1' })
  check('existing site meta is rewritten, not duplicated', rewritten.head?.children.length === 1 &&
    rewritten.meta?.getAttribute('content') === expected && rewritten.writes === 1)

  // Fit mode pins initial/minimum/maximum scale equally so Android WebView
  // does not auto-zoom into focused inputs, and re-pins on frame width changes.
  check('pinned fit meta sets initial, minimum, and maximum scale equally',
    viewportMetaContent('tablet', true, 0.372) === 'width=834, initial-scale=0.372, minimum-scale=0.372, maximum-scale=0.372')
  check('pinned fit meta drops trailing zeros from scale',
    viewportMetaContent('tablet', true, 0.25) === 'width=834, initial-scale=0.25, minimum-scale=0.25, maximum-scale=0.25')
  check('lockScale is ignored for phone and actual size',
    viewportMetaContent('mobile', true, 0.5) === viewportMetaContent('mobile', true) &&
    viewportMetaContent('tablet', false, 0.5) === viewportMetaContent('tablet', false))

  const desktopPinnedJs = viewportInjection('desktop', true, 0.215)
  const removedTokens = ['touchstart', 'pointerdown', 'focusin', 'focusout', 'LOCK_ON_FOCUS', 'lockedContent']
  check('pinned desktop injection locks min/max scale and omits focus-lock code',
    desktopPinnedJs.includes('minimum-scale=0.215, maximum-scale=0.215') &&
    removedTokens.every((tok) => !desktopPinnedJs.includes(tok)))
  check('unpinned desktop fit injection still carries open zoom bounds',
    viewportInjection('desktop', true).includes('width=1440, minimum-scale=0.1, maximum-scale=5'))

  const desktopFocus = runViewportScript(desktopPinnedJs, { visualViewport: { width: 1440, scale: 0.215 } })
  const textInput = { nodeType: 1, tagName: 'INPUT', isContentEditable: false, getAttribute: (k: string) => (k === 'type' ? 'search' : null) }
  const beforeFocus = desktopFocus.meta?.getAttribute('content')
  desktopFocus.setActiveElement(textInput)
  desktopFocus.fire('focusin', { target: textInput })
  desktopFocus.fire('touchstart', { target: textInput })
  check('focusin and touchstart on a text input leave meta content unchanged',
    desktopFocus.meta?.getAttribute('content') === beforeFocus &&
    beforeFocus === 'width=1440, initial-scale=0.215, minimum-scale=0.215, maximum-scale=0.215')

  const repin = runViewportScript(desktopPinnedJs, { visualViewport: { width: 1440, scale: 0.215 } })
  repin.fire('resize')
  repin.flushTimeouts()
  const unchangedWidth = repin.meta?.getAttribute('content')
  repin.setVisualViewport({ width: 834, scale: 0.215 })
  repin.fire('resize')
  repin.flushTimeouts()
  const narrowedWidth = repin.meta?.getAttribute('content')
  check('re-pins scale on frame width change and stays put when width is unchanged',
    unchangedWidth === 'width=1440, initial-scale=0.215, minimum-scale=0.215, maximum-scale=0.215' &&
    narrowedWidth === 'width=1440, initial-scale=0.1245, minimum-scale=0.1245, maximum-scale=0.1245' &&
    narrowedWidth === viewportMetaContent('desktop', true, 0.1245))

  // ── Persistence + selection races ──────────────────────────────────────
  const store = memoryStorage()
  _useBrowserViewportStorageForTests(store)
  await loadBrowserViewport()
  check('empty storage starts on mobile', browserViewportAtom.get() === 'mobile')
  await selectBrowserViewport('laptop')
  check('selection updates the shared atom immediately', browserViewportAtom.get() === 'laptop')
  check('selection is persisted', store.map.get(STORAGE_KEY) === 'laptop')
  check('load is idempotent (no second restore)', (await loadBrowserViewport()) === 'laptop' && browserViewportAtom.get() === 'laptop')

  // Explicit choice during an in-flight storage read MUST win, and the late
  // read must not be reported back to a caller as the current profile.
  let resolveSlowRead: (v: string | null) => void = () => {}
  const slowMap = new Map(store.map)
  const slowStore = {
    getItem: () => new Promise<string | null>((r) => { resolveSlowRead = r }),
    setItem: async (k: string, v: string) => { slowMap.set(k, v) },
  }
  _useBrowserViewportStorageForTests(slowStore)
  const inFlight = loadBrowserViewport()
  await selectBrowserViewport('desktop')
  resolveSlowRead('tablet')
  const restored = await inFlight
  check('explicit selection beats an in-flight storage restore', browserViewportAtom.get() === 'desktop' &&
    restored === 'desktop' && slowMap.get(STORAGE_KEY) === 'desktop' && (await loadBrowserViewport()) === 'desktop')

  // Simulate a process restart: same storage, fresh in-memory atom/promise.
  _useBrowserViewportStorageForTests(store)
  check('fresh process starts at the default before restore', browserViewportAtom.get() === 'mobile')
  await loadBrowserViewport()
  check('saved profile is restored on cold start', browserViewportAtom.get() === 'laptop')

  // Corrupt and failing storage must never wedge the browser.
  store.map.set(STORAGE_KEY, 'nope')
  _useBrowserViewportStorageForTests(store)
  await loadBrowserViewport()
  check('corrupt persisted value falls back to mobile', browserViewportAtom.get() === 'mobile')
  _useBrowserViewportStorageForTests({
    getItem: async () => { throw new Error('storage unavailable') },
    setItem: async () => { throw new Error('storage unavailable') },
  })
  await loadBrowserViewport()
  check('storage read failure keeps the default', browserViewportAtom.get() === 'mobile')
  await selectBrowserViewport('tablet' as BrowserViewportId)
  check('selection still applies when the write fails', browserViewportAtom.get() === 'tablet')
  _useBrowserViewportStorageForTests(null)

  console.log(`
${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
