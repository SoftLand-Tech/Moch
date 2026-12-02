/**
 * Browser viewport profiles — the single source of truth for the visible
 * Browser screen AND the always-on AgentBrowserHost.
 *
 * A profile changes the WEB PAGE's CSS viewport and its user agent, then the
 * browser screen renders that fixed-size WebView inside a centered device
 * frame. The frame is fit to the available canvas without changing the page's
 * real innerWidth/innerHeight — matching the familiar responsive-device
 * preview used by desktop browser tools.
 *
 * Phone is the default and uses the mobile UA. Its 390×844 page viewport is
 * explicit so the preview frame matches the selected dimensions. Persisted
 * with AsyncStorage (the same
 * mechanism as locale/theme), read lazily so node-side tests can inject a
 * fake storage backend (no react-native import at module scope).
 */
import { atom } from 'nanostores'

export type BrowserViewportId = 'mobile' | 'tablet' | 'tabletLandscape' | 'laptop' | 'desktop'

/** Fixed all-profile UA strings (anti-bot consistency — never rewrite mid-session). */
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
const TABLET_UA =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
const DESKTOP_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

export interface BrowserViewportProfile {
  id: BrowserViewportId
  /** i18n key of the short label used on the chip and in the chooser. */
  labelKey: string
  /** i18n key of the one-line explanation in the chooser. */
  descKey: string
  /** Ionicons glyph (falls back from the Mochi set — see components/Icon). */
  icon: string
  /** Fixed CSS viewport dimensions in px, also used to size the native WebView. */
  cssWidth: number
  cssHeight: number
  userAgent: string
  /** Phone mirrors the live app width instead of using a desktop-style preview frame. */
  responsive?: boolean
}

/** Ordered small → large; the order is also the chooser order. */
export const BROWSER_VIEWPORT_PROFILES: readonly BrowserViewportProfile[] = [
  {
    id: 'mobile',
    labelKey: 'browser.viewport.mobile',
    descKey: 'browser.viewport.mobileDesc',
    icon: 'phone-portrait-outline',
    cssWidth: 390,
    cssHeight: 844,
    userAgent: MOBILE_UA,
    responsive: true,
  },
  {
    id: 'tablet',
    labelKey: 'browser.viewport.tablet',
    descKey: 'browser.viewport.tabletDesc',
    icon: 'tablet-portrait-outline',
    cssWidth: 834,
    cssHeight: 1112,
    userAgent: TABLET_UA,
  },
  {
    id: 'tabletLandscape',
    labelKey: 'browser.viewport.tabletLandscape',
    descKey: 'browser.viewport.tabletLandscapeDesc',
    icon: 'tablet-landscape-outline',
    cssWidth: 1112,
    cssHeight: 834,
    userAgent: TABLET_UA,
  },
  {
    id: 'laptop',
    labelKey: 'browser.viewport.laptop',
    descKey: 'browser.viewport.laptopDesc',
    icon: 'laptop-outline',
    cssWidth: 1280,
    cssHeight: 800,
    userAgent: DESKTOP_UA,
  },
  {
    id: 'desktop',
    labelKey: 'browser.viewport.desktop',
    descKey: 'browser.viewport.desktopDesc',
    icon: 'desktop-outline',
    cssWidth: 1440,
    cssHeight: 900,
    userAgent: DESKTOP_UA,
  },
]

export const DEFAULT_BROWSER_VIEWPORT: BrowserViewportId = 'mobile'
const STORAGE_KEY = 'hermes.browser.viewport.v1'

/** The active profile id. Both browser surfaces subscribe to this atom. */
export const browserViewportAtom = atom<BrowserViewportId>(DEFAULT_BROWSER_VIEWPORT)

export function isBrowserViewportId(v: unknown): v is BrowserViewportId {
  return BROWSER_VIEWPORT_PROFILES.some((p) => p.id === v)
}

export function getBrowserViewport(id: BrowserViewportId): BrowserViewportProfile {
  return BROWSER_VIEWPORT_PROFILES.find((p) => p.id === id) ?? BROWSER_VIEWPORT_PROFILES[0]
}

/** Pure: parse a persisted value, falling back to the mobile default. */
export function parseBrowserViewportId(raw: unknown): BrowserViewportId {
  return isBrowserViewportId(raw) ? raw : DEFAULT_BROWSER_VIEWPORT
}

/** Minimum visual fit scale, for very small browser panes. */
export const MIN_VIEWPORT_FIT_SCALE = 0.05

/**
 * Identity of a fit computation: preset + canvas WIDTH only.
 *
 * The scale is a document-level value — changing it rewrites the page's meta
 * viewport and reloads the WebView. It must therefore never depend on canvas
 * HEIGHT, which changes constantly without the user navigating: the on-screen
 * keyboard shrinks the browser field while they type into a page input, and the
 * URL bar blurs right after they submit. Treating those as a re-fit reloaded
 * the page and aborted the navigation (Google came back; typed URLs were
 * lost). Rotation / split-screen is a width change and still re-fits.
 */
export function viewportFitKey(id: BrowserViewportId, canvasWidthDp: number): string {
  return `${id}:${Number.isFinite(canvasWidthDp) ? Math.round(canvasWidthDp) : 0}`
}

/**
 * Fit a fixed viewport frame into the available canvas. Scaling is applied to
 * the native frame only; the WebView itself keeps its exact CSS width/height.
 */
export function viewportFitScale(
  cssWidth: number,
  cssHeight: number,
  canvasWidthDp: number,
  canvasHeightDp: number,
): number {
  if (![cssWidth, cssHeight, canvasWidthDp, canvasHeightDp].every(Number.isFinite) ||
      cssWidth <= 0 || cssHeight <= 0 || canvasWidthDp <= 0 || canvasHeightDp <= 0) return 1
  const raw = Math.min(1, canvasWidthDp / cssWidth, canvasHeightDp / cssHeight)
  return Math.max(MIN_VIEWPORT_FIT_SCALE, raw)
}

/**
 * Compute the exact dp dimensions of an emulated device frame inside the stage.
 * Returns null for responsive profiles (Phone) or before the stage has laid out.
 * Wide and tall presets both keep their width when the keyboard opens; a tall
 * frame only gets shorter, and the page scrolls inside it so inputs stay
 * reachable above the keys.
 */
export function emulatedDeviceSize(
  profile: Pick<BrowserViewportProfile, 'cssWidth' | 'cssHeight' | 'responsive'>,
  stage: { width: number; height: number; resting: number },
  inset: number,
): { width: number; height: number } | null {
  if (profile.responsive || stage.width <= 0 || stage.resting <= 0) return null
  const availW = Math.max(1, stage.width - inset * 2)
  const availHResting = Math.max(1, stage.resting - inset * 2)
  const scale = Math.min(1, availW / profile.cssWidth, availHResting / profile.cssHeight)
  const width = Math.max(1, Math.floor(profile.cssWidth * scale))
  const fullHeight = Math.max(1, Math.round((width * profile.cssHeight) / profile.cssWidth))
  return {
    width,
    height: fullHeight + inset * 2 <= stage.height ? fullHeight : Math.max(1, stage.height - inset * 2),
  }
}

/**
 * Pure: compute the viewport meta content for the selected profile. Fit mode
 * pins the page scale to the fit scale because Android WebView's
 * zoom-into-focused-field is only off when minimum-scale equals maximum-scale;
 * the price is no pinch-zoom in Fit mode; Phone and Actual size keep zoom.
 */
export function viewportMetaContent(id: BrowserViewportId, fit = true, lockScale?: number): string {
  const profile = getBrowserViewport(id)
  if (profile.responsive) return 'width=device-width, initial-scale=1, maximum-scale=5'
  if (!fit) return `width=${profile.cssWidth}, initial-scale=1, minimum-scale=0.1, maximum-scale=5`
  if (typeof lockScale === 'number' && Number.isFinite(lockScale) && lockScale > 0) {
    const s = Math.floor(lockScale * 10000) / 10000
    if (s > 0) return `width=${profile.cssWidth}, initial-scale=${s}, minimum-scale=${s}, maximum-scale=${s}`
  }
  return `width=${profile.cssWidth}, minimum-scale=0.1, maximum-scale=5`
}

/**
 * Pure: document-start script that gives the page a REAL fixed-width CSS
 * layout viewport. Runs before content (injectedJavaScriptBeforeContentLoaded)
 * and re-applies on DOMContentLoaded/load and on later head mutations so SPAs
 * and pages that write their own viewport meta cannot undo it. Every preset,
 * including Phone, owns its selected width.
 */
export function viewportInjection(id: BrowserViewportId, fit = true, lockScale?: number): string {
  const profile = getBrowserViewport(id)
  const content = viewportMetaContent(id, fit, lockScale)
  const pinnedScale =
    !profile.responsive && fit && typeof lockScale === 'number' && Number.isFinite(lockScale) && lockScale > 0
      ? Math.floor(lockScale * 10000) / 10000
      : 0
  const refitBlock =
    pinnedScale > 0
      ? `
  var CSS_WIDTH = ${profile.cssWidth};
  var pinned = ${pinnedScale};
  var refitTimer = null;
  function fitScale() {
    var vv = window.visualViewport;
    if (vv && typeof vv.width === 'number' && typeof vv.scale === 'number' &&
        isFinite(vv.width) && isFinite(vv.scale) && vv.width > 0 && vv.scale > 0) {
      return (vv.width * vv.scale) / CSS_WIDTH;
    }
    return 0;
  }
  function refit() {
    var s = fitScale();
    if (!s) return;
    s = Math.floor(s * 10000) / 10000;
    if (s <= 0) return;
    if (Math.abs(s - pinned) < 0.001) return;
    pinned = s;
    CONTENT = 'width=' + CSS_WIDTH + ', initial-scale=' + s + ', minimum-scale=' + s + ', maximum-scale=' + s;
    apply();
  }
  function scheduleRefit() {
    if (refitTimer) clearTimeout(refitTimer);
    refitTimer = setTimeout(function () { refitTimer = null; refit(); }, 150);
  }
  window.addEventListener('resize', scheduleRefit);
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', scheduleRefit);
  }
  window.addEventListener('load', scheduleRefit);`
      : ''
  return `(function(){
  var CONTENT = ${JSON.stringify(content)};
  var watched = false;
  function apply() {
    try {
      var meta = document.querySelector('meta[name="viewport"]');
      if (!meta) {
        // The meta must live in <head> to be honored. At document start the
        // head may not exist yet — the bounded retry below covers that case.
        if (!document.head) return false;
        meta = document.createElement('meta');
        meta.name = 'viewport';
        document.head.appendChild(meta);
      }
      if (meta.getAttribute('content') !== CONTENT) meta.setAttribute('content', CONTENT);
      if (!watched && document.head && typeof MutationObserver === 'function') {
        try {
          watched = true;
          new MutationObserver(function () {
            var cur = document.querySelector('meta[name="viewport"]');
            if (!cur || cur.getAttribute('content') !== CONTENT) apply();
          }).observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ['content'] });
        } catch (err) { watched = false; }
      }
      return true;
    } catch (e) { return false; }
  }
  if (!apply()) {
    var tries = 0;
    var timer = setInterval(function () { if (apply() || ++tries > 40) clearInterval(timer); }, 25);
  }
  document.addEventListener('DOMContentLoaded', apply);
  window.addEventListener('load', apply);${refitBlock}
})();`
}

// ── Persistence (lazy native module, injectable in node tests) ──────────────

type StorageLike = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
}

let storageOverride: StorageLike | null = null
let loadPromise: Promise<BrowserViewportId> | null = null
/** An explicit tap always wins over a late storage restore. */
let userSelected = false

function storage(): StorageLike {
  if (storageOverride) return storageOverride
  // AsyncStorage pulls in native modules at import time — keep it out of the
  // static graph so the profile/injection helpers stay node-testable.
  return require('@react-native-async-storage/async-storage').default as StorageLike
}

/** Test seam — replace storage and reset the in-memory preference/promise. */
export function _useBrowserViewportStorageForTests(s: StorageLike | null) {
  storageOverride = s
  loadPromise = null
  userSelected = false
  browserViewportAtom.set(DEFAULT_BROWSER_VIEWPORT)
}

/**
 * Restore the saved profile. Idempotent and cached per process: both the
 * root AgentBrowserHost and the Browser screen call it, but storage is read
 * (and the atom published) once. Failures keep the mobile default.
 */
export function loadBrowserViewport(): Promise<BrowserViewportId> {
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const saved = parseBrowserViewportId(await storage().getItem(STORAGE_KEY))
        if (!userSelected) browserViewportAtom.set(saved)
      } catch {
        // Storage failure keeps whatever the atom already holds.
      }
      return browserViewportAtom.get()
    })()
  }
  // Always report the LIVE value: a selection made while the read was in
  // flight must never be reported back to a caller as the old profile.
  return loadPromise.then(() => browserViewportAtom.get())
}

/** Select a profile immediately and persist it for the next cold start. */
export function selectBrowserViewport(id: BrowserViewportId): Promise<void> {
  const profile = getBrowserViewport(id)
  userSelected = true
  browserViewportAtom.set(profile.id)
  try {
    return storage().setItem(STORAGE_KEY, profile.id).catch(() => {
      // Apply for this run even if storage is unavailable.
    })
  } catch {
    return Promise.resolve()
  }
}
