/**
 * The one door for "show this URL to the user" (BUG-135): every tappable
 * link in the app — chat markdown, command-output cards, terminal hit-test
 * taps — routes through here into a NEW tab of the built-in Browser screen,
 * never the OS browser.
 *
 * expo-router is imported HERE (and only here in this chain): browserRelay
 * must stay node-safe for scripts/test-browser-relay.ts, so the router
 * touch lives in this RN-only leaf, not in the store module.
 */
import { router } from 'expo-router'
import { addTab, browserTabs, closeTab } from './browserRelay'
import { normalizeTerminalUrl } from './terminal'

/**
 * One-shot "return trip" watcher (the OAuth sign-in flow): while armed, the
 * first tab navigation whose URL matches `match` closes that tab and runs
 * `onMatch` once — the caller brings the user back and finishes its flow.
 * The Browser screen feeds every navigation through checkTabWatch.
 */
export interface TabWatch {
  match: RegExp
  onMatch: (tabId: string) => void
}

let tabWatch: TabWatch | null = null

/**
 * Sanitize (http/https only — trailing punctuation/angle brackets are
 * trimmed by normalizeTerminalUrl), open a fresh Browser tab with that URL,
 * and navigate to the screen, returning the new tab id (null on invalid
 * input). Invalid input is a no-op (the caller already treated the tap as
 * inert). Passing `watch` arms the one-shot return trip; a call without one
 * clears any watcher left armed. Callers whose flow ends first must call
 * `disarmTabWatch` themselves — a callback that arrives later is stale.
 *
 * Known deferred quirk: while the Browser screen is closed, this addTab's
 * syncActiveUrl can race the hidden AgentBrowserHost tab's own sync for the
 * relay's /json/list filter (last writer wins). Harmless — the new tab
 * still mounts with the right URL, and the agent's targeting re-syncs on
 * the screen's next navigation event.
 */
export function openInAppBrowserTab(url: string, watch?: TabWatch): string | null {
  const clean = normalizeTerminalUrl(url)
  if (!clean) return null
  // Arm (or clear) the watcher BEFORE the tab mounts — arming after would
  // race nothing on the JS thread, but this order reads as the contract.
  tabWatch = watch ?? null
  const tab = addTab(clean)
  try {
    router.navigate('/(tabs)/browser')
  } catch {
    // Router not mounted yet (early launch) — the tab exists in the store;
    // opening the screen manually shows it.
  }
  return tab.id
}

/** Drop an armed return trip when its flow ends before the callback arrives. */
export function disarmTabWatch(): void {
  tabWatch = null
}

/**
 * The Browser screen calls this from onNavigationStateChange. When the armed
 * watcher matches, it fires ONCE: the tab closes (unless it is the strip's
 * last one — same never-close-to-zero rule as the relay's tab ops) and the
 * caller's onMatch brings the user back. True = this navigation is handled;
 * the screen skips its own store updates for it.
 */
export function checkTabWatch(tabId: string, url: string): boolean {
  const watch = tabWatch
  if (!watch || !watch.match.test(url)) return false
  tabWatch = null
  if (browserTabs.get().length > 1) closeTab(tabId)
  watch.onMatch(tabId)
  return true
}
